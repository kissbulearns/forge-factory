/** The house style every web application the factory builds starts from: one self-contained stylesheet and a base page. */

export const APP_CSS = `/* Forge Factory web app style. Copy unchanged to static/app.css; put page-specific rules in static/page.css. */
:root {
  color-scheme: light dark;
  --bg: #f5f7fb; --panel: #ffffff; --panel-2: #f0f3f9; --line: #e2e7f0; --text: #1b2333; --muted: #5d6b82;
  --accent: #3b5bdb; --accent-2: #2f4ac0; --accent-soft: #e8edff;
  --ok: #1f9d55; --ok-soft: #e3f6ec; --warn: #b7791f; --warn-soft: #fdf3e1; --bad: #d64545; --bad-soft: #fde8e8; --info: #2b7bb9; --info-soft: #e5f1fb;
  --radius: 12px; --shadow: 0 1px 2px rgba(16, 24, 40, .06), 0 4px 16px rgba(16, 24, 40, .06);
  --font: "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: "Cascadia Mono", Consolas, "SFMono-Regular", Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f141c; --panel: #161d28; --panel-2: #1c2533; --line: #273244; --text: #e6ebf3; --muted: #93a1b8;
    --accent: #7c95ff; --accent-2: #9aadff; --accent-soft: #1f2a4a;
    --ok: #4cc38a; --ok-soft: #15301f; --warn: #e0a84a; --warn-soft: #33270f; --bad: #f07070; --bad-soft: #3a1818; --info: #5fb0ea; --info-soft: #12293a;
    --shadow: 0 1px 2px rgba(0, 0, 0, .4), 0 4px 16px rgba(0, 0, 0, .3);
  }
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 var(--font); -webkit-font-smoothing: antialiased; }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
h1, h2, h3 { line-height: 1.25; margin: 0 0 .5em; font-weight: 650; letter-spacing: -.01em; }
h1 { font-size: 1.6rem; } h2 { font-size: 1.2rem; } h3 { font-size: 1rem; }
p { margin: 0 0 1em; } code, .mono { font-family: var(--mono); font-size: .92em; }
.muted { color: var(--muted); } .small { font-size: .85rem; } .right { text-align: right; } .num { text-align: right; font-variant-numeric: tabular-nums; }

/* Layout */
.topbar { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 16px; padding: 12px 24px; background: color-mix(in srgb, var(--panel) 88%, transparent); backdrop-filter: saturate(1.4) blur(8px); border-bottom: 1px solid var(--line); }
.topbar .brand { font-weight: 700; font-size: 1.05rem; display: flex; align-items: center; gap: 10px; color: var(--text); }
.topbar .brand::before { content: ""; width: 22px; height: 22px; border-radius: 7px; background: linear-gradient(135deg, var(--accent), #8b5cf6); }
.topbar nav { display: flex; gap: 4px; margin-left: 8px; }
.topbar nav a { padding: 6px 12px; border-radius: 8px; color: var(--muted); font-weight: 500; }
.topbar nav a:hover, .topbar nav a[aria-current="page"] { background: var(--panel-2); color: var(--text); text-decoration: none; }
.topbar .spacer { flex: 1; }
.container { max-width: 1200px; margin: 0 auto; padding: 28px 24px 48px; }
.page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 20px; }
.page-head p { margin: 4px 0 0; color: var(--muted); }
.grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); }
.stack > * + * { margin-top: 16px; }
.row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

/* Surfaces */
.card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); padding: 18px 20px; }
.card > h2:first-child, .card > h3:first-child { margin-bottom: 12px; }
.card.flush { padding: 0; overflow: hidden; }
.stat { display: flex; flex-direction: column; gap: 4px; }
.stat .value { font-size: 1.8rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.stat .label { color: var(--muted); font-size: .85rem; text-transform: uppercase; letter-spacing: .04em; }

/* Tables */
.table-wrap { overflow: auto; border-radius: var(--radius); border: 1px solid var(--line); background: var(--panel); box-shadow: var(--shadow); max-height: 70vh; }
table { width: 100%; border-collapse: separate; border-spacing: 0; }
th, td { padding: 10px 14px; text-align: left; border-bottom: 1px solid var(--line); white-space: nowrap; }
thead th { position: sticky; top: 0; z-index: 1; background: var(--panel-2); color: var(--muted); font-size: .8rem; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
tbody tr:nth-child(even) td { background: color-mix(in srgb, var(--panel-2) 45%, var(--panel)); }
tbody tr:hover td { background: var(--accent-soft); }
tbody tr:last-child td { border-bottom: 0; }
tbody th { position: sticky; left: 0; background: var(--panel); font-weight: 600; }
tfoot td { font-weight: 700; background: var(--panel-2); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }

/* Controls */
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 36px; padding: 0 16px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--text); font: 600 .9rem var(--font); cursor: pointer; transition: background .15s, border-color .15s, transform .05s; }
.btn:hover { background: var(--panel-2); text-decoration: none; } .btn:active { transform: translateY(1px); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; } .btn.primary:hover { background: var(--accent-2); }
.btn.danger { color: var(--bad); }
.btn:disabled, .btn[aria-busy="true"] { opacity: .6; cursor: default; }
.btn[aria-busy="true"]::before { content: ""; width: 14px; height: 14px; border-radius: 50%; border: 2px solid currentColor; border-right-color: transparent; animation: spin .7s linear infinite; }
input, select, textarea { font: inherit; color: inherit; background: var(--panel); border: 1px solid var(--line); border-radius: 9px; padding: 8px 12px; min-height: 36px; }
input:focus, select:focus, textarea:focus, .btn:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
label.field { display: flex; flex-direction: column; gap: 6px; font-weight: 500; font-size: .9rem; }

/* Status */
.badge { display: inline-flex; align-items: center; gap: 6px; padding: 2px 10px; border-radius: 999px; font-size: .8rem; font-weight: 600; background: var(--panel-2); color: var(--muted); }
.badge.ok { background: var(--ok-soft); color: var(--ok); } .badge.warn { background: var(--warn-soft); color: var(--warn); }
.badge.bad { background: var(--bad-soft); color: var(--bad); } .badge.info { background: var(--info-soft); color: var(--info); }
.alert { padding: 12px 16px; border-radius: 10px; border: 1px solid var(--line); background: var(--panel-2); }
.alert.ok { background: var(--ok-soft); border-color: transparent; } .alert.warn { background: var(--warn-soft); border-color: transparent; }
.alert.bad { background: var(--bad-soft); border-color: transparent; color: var(--bad); }
.empty { text-align: center; padding: 48px 16px; color: var(--muted); }
.skeleton { display: inline-block; min-width: 3em; height: 1em; border-radius: 6px; background: linear-gradient(90deg, var(--panel-2), var(--line), var(--panel-2)); background-size: 200% 100%; animation: shimmer 1.2s infinite; }
.footer { color: var(--muted); font-size: .8rem; text-align: center; padding: 24px; }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes shimmer { to { background-position: -200% 0; } }
@media (max-width: 640px) { .container { padding: 18px 14px 36px; } .topbar { padding: 10px 14px; } th, td { padding: 8px 10px; } }
`;

export const BASE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{% block title %}{{ app_name }}{% endblock %}</title>
  <link rel="stylesheet" href="{{ url_for('static', filename='app.css') }}">
  {% block head %}{% endblock %}
</head>
<body>
  <header class="topbar">
    <a class="brand" href="{{ url_for('index') }}">{{ app_name }}</a>
    <nav>{% block nav %}{% endblock %}</nav>
    <span class="spacer"></span>
    {% block actions %}{% endblock %}
  </header>
  <main class="container">
    {% with messages = get_flashed_messages(with_categories=true) %}{% for cat, msg in messages %}<div class="alert {{ cat }}" role="status">{{ msg }}</div>{% endfor %}{% endwith %}
    {% block content %}{% endblock %}
  </main>
  <footer class="footer">{{ app_name }} · built by Forge Factory</footer>
  {% block scripts %}{% endblock %}
</body>
</html>
`;

export const STYLE_SKILL_BODY = `## When to use
Every web application or page you build or change. The house style is mandatory, so tools look alike and modern without anyone asking.

## How
1. Copy \`app.css\` from this skill **unchanged** to \`static/app.css\`. Put anything page-specific in \`static/page.css\`; do not edit app.css in an application.
2. Build every page on \`base.html\` from this skill (Flask/Jinja: \`templates/base.html\`, pass \`app_name\`, and give the home route the endpoint name \`index\`). For another stack, keep the same markup and classes.
3. No CSS frameworks, web fonts, icon fonts or scripts from the internet: operators open these pages from the office network, and the server may have no internet access. Small inline SVG icons are fine.
4. Plain JavaScript only when a page needs it (fetch, buttons). No build step.

## Building blocks (classes in app.css)
- Page: \`.topbar\` (brand, \`nav a\`, \`[aria-current=page]\`), \`.container\`, \`.page-head\` with an h1 and a one-line \`p\` saying what the page shows.
- Surfaces: \`.card\`, \`.card.flush\` (for a table inside), \`.grid\` of \`.card.stat\` (\`.value\`, \`.label\`) for headline numbers.
- Tables: wrap in \`.table-wrap\`; headers in \`thead\`; a row label as \`tbody th\` (stays put on horizontal scroll); numbers in \`td.num\`; totals in \`tfoot\`. Show "—" for no value, never an empty cell or "None".
- Controls: \`.btn\`, \`.btn.primary\` for the main action (one per page), \`.btn.danger\`. While work runs set \`aria-busy="true"\` and \`disabled\` on the button (it shows a spinner).
- Status: \`.badge.ok|warn|bad|info\`, \`.alert.ok|warn|bad\`, \`.empty\` for no data, \`.skeleton\` for a value still loading.

## Behaviour
- Long or per-item work (one call per org, per file…) runs in the background request, not in the page load: the page renders at once, a button starts the work, and results fill in as they come, each item with its own status. One failing item shows a \`.badge.bad\` with a short reason in that row; the rest still show.
- Show when data was fetched ("Fetched 14:32, 12 of 13 orgs answered").
- Never render a credential, token or connection string, not even masked.
- Light and dark mode come from app.css; do not hard-code colours in pages.
`;
