# Forge Factory

A software factory that lives on a Windows application server. You talk to it from a browser on your
laptop; it inventories what the server hosts, learns the codebases you point it at, and moves change
requests through a fixed line — **intake → spec → build → gate → review → approval → publish** — with a
verified backup before every publish and a rollback after it.

It is a stand-alone project: Node.js 20+, one bundled server file and a static web UI. Nothing is
installed at run time; the build bundles its few libraries (the `pg` PostgreSQL client among them).

> **Status: 0.2, in early use.** The factory now runs on a Windows server, under an administrator
> account, and this version contains what that turned up. Still untested: a worker under a non-admin
> account registering tasks (and the task-folder permissions `install-windows.ps1` sets for it), and
> sending email from generated applications. Treat the first run on your server as a test, on a
> non-production application.

## What it does

| Area | What you get |
|---|---|
| **Chat** | Ask about the server, an application, or a skill. Streaming answers, tool cards, approvals inline. Optional spoken replies using the voices installed on your laptop, with an animated orb, pause and stop (**Esc**). |
| **Attachments** | Paste, drop or pick screenshots, logs, Word, Excel and PDF files in chat and change requests. See *Attachments*. |
| **Inventory** | A read-only scan of IIS sites, applications, app pools and Task Scheduler jobs. System tasks are set aside with a reason. It suggests catalog entries; it never creates one. `inventory.taskAuthors` limits it to tasks by your own authors; the rest are only counted. |
| **Catalog** | The explicit list of applications the factory may touch. An entry is a *draft* until an administrator approves it, and goes back to draft if its folders, commands or allowed actions change. |
| **Onboarding a codebase** | Add an entry that points at a folder, run **Analyse codebase**, and the agent writes a profile (stack, layout, build, test, deploy, risks) that every later job on that application reads. Its proposals for build/test commands wait for you to accept them. |
| **Change requests** | One job per request, in its own copy of the source. A deterministic gate runs the catalog's build and test commands; a second agent reviews the diff; a person approves the publish. If the checks pass but the reviewer still objects after the last round, the open findings go on the publish approval for that person to decide. |
| **Fast track** | For small changes to development applications: straight from request to publish approval. See *Fast track*. |
| **Publish and rollback** | Preview of files to add/replace, a full hashed snapshot of the published folder (and of the source folder, when it is a separate one), publish, optional health check, deployment record. Rollback restores both folders and needs its own approval. A publish that stops part-way can be retried from the same job. |
| **Skills** | A library of reusable knowledge — a system's schema, proven queries, procedures, pitfalls. The agent sees the index in every job and loads a skill when the request falls in its area. It can draft new skills; a developer approves the save. Two starter templates ship (`financial-services-app`, `service-cloud-case-management`); they are placeholders until you verify them against your orgs. The `web-app-style` skill gives every web page the factory builds one look, with no outside CSS, fonts or scripts. |
| **Rules** | Three layers: guardrails enforced in code, *operator rules* you write in the UI (global, or scoped to applications or file patterns, like Cursor's global rules), and project rules read from each codebase (`AGENTS.md`, `.forge/rules`, `.cursor/rules/*.mdc`, `.cursorrules`, `.clinerules`). |
| **New applications** | **New application** in the catalog creates empty source and published folders under `newApps` and a draft entry, from the browser. A change request then builds the tool. |
| **Running and scheduling** | An application can be run by its `run.bat`, put on a Windows schedule, or kept running as a small web service on a port from `runtime.portRange`. Each is one scheduled task in the factory's own task folder, registered and changed only through an approval (see *Running applications*). |
| **Audit** | Hash-chained, append-only records of every sign-in, approval, publish, rollback and runtime change; `factory verify-audit` recomputes the chains. |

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

1. Install Node.js 20 or later. Extract the release zip on the server (for example to `D:\ForgeFactory\app`).
2. The release zip is already built. From a copy of the source instead, run `npm ci` then `npm run build` in this folder.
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
| `allowedRoots` | The only folders a source path, published path or backup location may sit in. Empty means nothing can be registered, apart from folders approved under `folderLimit`. |
| `folderLimit` | Optional, e.g. `["D:\\"]`. Lets a releaser approve more folders from the browser, inside this limit. Omit it to keep that off. See *Approving folders*. |
| `salesforce.orgs` | Org aliases the read-only query tools may use. Empty means the tools refuse. `maxRows` caps every query. See *Connecting to Salesforce*. |
| `newApps` | `{ "sourceRoot", "publishedRoot" }`: where **New application** creates folders. Both must be inside `allowedRoots` or an approved folder. Omit it to turn the button off. |
| `runtime` | `{ "taskFolder", "portRange", "bindHost", "runTimeoutMinutes", "python" }`. `taskFolder` defaults to `\ForgeFactory\Apps\`; `portRange` (e.g. `[8801, 8899]`) is required for services; `bindHost` is the address services listen on (defaults to `host`); `python` is the interpreter that creates each application's `.venv` (default `python`). See *Running applications*. |
| `inventory.taskAuthors` | Optional, e.g. `["DOMAIN\\*"]`. Only scheduled tasks by these authors are read, plus the factory's own. Empty reads every task. |
| `model.fastReasoningEffort` | Reasoning effort for fast-track builds. Default `low`. |
| `maxRounds` | How many build → gate → review rounds a change gets before it stops and asks for direction. |
| `backupRetention` | Snapshots kept per application (an entry can override it). |
| `approvalTtlMinutes` | An unanswered approval expires after this long. |
| `pricing` | Your per-million-token rates, to show a cost per job. Zero hides nothing; it just shows $0. |

### Approving folders

With `folderLimit` set, a releaser can approve an application's folder from the catalog dialog or under
**Settings → Folders the factory may use**, with no config edit or restart. The folder must exist and be
inside the limit. A whole drive, the Windows and program folders, and the factory's own data, secrets
and program folders are always refused, and so is any folder that contains one of them. Approvals are
re-checked every time they are used, audited, and can be revoked once no catalog entry uses the folder.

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
    "automation-db": { "access": "select", "description": "Data the automations read and write.",
                       "protectedColumns": ["public.org_registry.password", "public.org_registry.*_secret*"] },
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
- `protectedColumns` (`schema.table.column` or `table.column`, `*` allowed in the column part) are
  refused outright in ad-hoc queries. The factory asks PostgreSQL for the query plan first and walks
  it, so renaming a column (`AS note`), selecting the whole row (`o.*`, `row_to_json(o)`), using it in
  a filter, sort or join, or going through a view or CTE is caught. A query that calls a function
  defined in the database (rather than a built-in) is refused too, because its body cannot be checked.
  Named statements are not affected: they are reviewed when you write them.
- Connection details go in the worker's secrets file as `PG_<NAME>_URL` (or host, database, user,
  password); see `.env.example`.
- The database role is the real boundary. Give each connection a role with only the grants it needs,
  and keep the credentials table on its own `internal` connection with its own role.
- The *Automation database* skill template is where the agent records the layout and which statement
  to use when, so later jobs do not rediscover it.

### Running applications

An approved catalog entry whose allowed actions include `run` and `schedule` gets a **Run and schedule** card:

| Kind | What the factory registers |
|---|---|
| `batch` | A task that runs the entry file (default `run.bat` in the published folder) on a schedule: none, at startup, daily, weekly or every N minutes. **Run** runs it directly and shows the output. |
| `service` | A task that keeps a web application running on a port from `runtime.portRange`, restarted by a five-minute watchdog trigger if it stops. The factory writes `APP_HOST` and `APP_PORT` into the application's `.env`. |

- What asks for approval: configuring, running, starting, stopping, restarting, enabling, disabling and
  removing each need a releaser. Steps that belong to a publish or rollback do not ask again: a running
  service is stopped while its files are replaced and started afterwards on that approval, and a fast
  track also sets the application running on it. For a production application, setting it running or
  restarting it after a publish still asks. Every step taken this way is audited as `approval.auto`.
- After a publish, the factory offers to set the application running as its `forge-app.json` says (a
  releaser approves that), or restarts it. If that fails or is rejected, the publish stays in place.
- Python: if the published folder has a `requirements.txt`, the worker creates `.venv` there and
  installs it, again only when the file changes. If exact versions cannot be installed, it retries
  without them and says so.
- Tasks are only ever created in `runtime.taskFolder`, are named `forge-<catalog id>`, and run as the
  worker's account with S4U (no stored password). The script that manages them refuses any other
  folder or name.
- The entry must be a `.bat` or `.cmd` inside the published folder; output goes to `logs\forge-runtime.log` there.
- **Stop** disables and stops the task. If the server process outlives it, it is stopped only when its
  command line or program is inside the published folder; otherwise it is left alone and reported.
- The application says what it is and what it needs in `forge-app.json`, which the agent publishes
  next to `run.bat`:

  ```json
  { "kind": "service",
    "settings": { "DATABASE_URL": "postgres:automation-db", "FLASK_SECRET_KEY": "generate", "LOG_LEVEL": "value:INFO" } }
  ```

  Sources are `postgres:<connection>[:host|port|database|user|password|sslmode]` (any connection that is
  not `internal`), `salesforce:<alias>:<client_id|client_secret|login_url|username|password|security_token>`
  (registered aliases only), `smtp:<host|port|from|user|password|tls>` (see *Email*), `generate[:bytes]` (made once, then kept) and `value:<text>`. On configure,
  start, restart and run the worker resolves them from its own secrets file and writes the application's `.env`;
  the approval lists each setting and its source, never a value, and the audit records the same. Nothing
  else from the secrets file (such as the model connection) can be named. The application's code then
  holds those credentials, so review what it does with them as you would any code that reads a `.env`.
- **Settings** (admin) writes values such as connection strings to the application's own `.env`. The
  values go straight to the worker through a one-time file and are never stored in a job, the audit or
  the model's context; only the key names are recorded.
- One-time setup by an administrator: `scripts\install-windows.ps1` creates the task folder and gives
  the worker account rights on it, and can add one firewall rule for `port` plus `runtime.portRange`,
  limited to a subnet.

#### Email

Generated applications can send mail through a relay you name in the worker's secrets file: `SMTP_HOST`,
`SMTP_PORT` (default 25), `SMTP_FROM`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_TLS` (default `false`);
see `.env.example`. With no `SMTP_HOST` the values arrive empty, and applications are built to run with
email turned off. Ask whoever runs the relay to allow this server first.

### Attachments

Up to 5 images and 5 files per message, 25 MB per file. The browser converts them, so the server only
receives images and plain text:

| Type | What is sent |
|---|---|
| Images | Scaled down to at most 1600 pixels |
| `.docx`, `.xlsx`, `.xlsm` | Their text; macros are never read |
| `.pdf` | The text of up to 60 pages; up to 3 pages with no text go as images |
| Logs, `.csv`, `.json`, `.sql` and other text | The text, up to 200,000 characters |

Older `.doc` and `.xls` files, archives and programs are refused. File text is redacted before it is
stored, and reaches the agent as quoted data. Images cannot be redacted: check a screenshot for
secrets before you send it. The model deployment must support image input.

### Fast track

A releaser can tick **Fast track** on a change request for a `development` application that has
publishing enabled. One builder makes the change and the automated checks run, with one retry; there is
no intake, spec or review, and nobody is asked until the publish. During the build, commands classed as
dangerous are refused and other commands run without asking. Nobody has looked at the change when the
publish approval appears, so read `diff.md` in the job's files first. Approving it also starts or
restarts the application.

### Roles

`viewer` reads · `investigator` asks and scans · `developer` raises change requests and approves
edits, commands and skill saves · `releaser` approves publishes,
rollbacks, runtime changes and folders, and may use fast track · `admin` approves catalog
entries, writes application settings, and manages rules and users. A user can be limited to named applications.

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
- The inventory only reads. The factory starts, stops, schedules and removes only its own tasks, in
  `runtime.taskFolder`, each on a person's approval: its own, or that of the publish or rollback it
  belongs to. A start after a reboot repeats what was already approved. It never touches another task, recycles an app pool,
  or runs `iisreset`. Publishing replaces files in place and says so in the preview.
- Publishing never deletes: files that exist only in the published folder are left alone.
- Salesforce access is describe and bounded `SELECT`, for registered aliases only. No DML, no
  deploy, no anonymous Apex. Sign-in and instance addresses must be HTTPS on a Salesforce host.
- Discovery never manages anything by itself: only approved catalog entries can be changed.

Known limits you should weigh before real use:

- State is files, written by one control plane and one worker. It is built for one server and a
  handful of operators, not a cluster.
- Sessions are in memory; restarting the control plane signs everyone out.
- Shell commands the agent proposes run as the worker's account after a developer approves them, or
  without asking in a fast track (dangerous ones are refused there).
  That account's permissions are the real boundary — make it a least-privilege one.
- Replacing files under a running IIS application can serve a mix of old and new files for a moment,
  and some stacks need a recycle to pick up a change. This version does not recycle; do that yourself
  for now, for a pool you know is dedicated.

## Not built yet

- An adapter for an external requirements/ticketing application. The local `Requirements` and
  `Tracker` stores in `src/factory/jobs.ts` are the seam for it (they could be backed by PostgreSQL).
- Starter templates for new tools (today a new application starts from empty folders).
- Services run as a scheduled task, not a Windows service. After a reboot they come back through a
  startup trigger or, where Windows refuses that trigger, the worker or the five-minute watchdog.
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
