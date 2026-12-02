import { spawn } from 'node:child_process';
import * as readline from 'node:readline';
import { verifyAudit } from './audit';
import { loadConfig } from './config';
import { ControlPlane } from './server';
import { Store } from './store';
import { ROLES, Role, Users } from './users';
import { Worker } from './worker';

const USAGE = `Forge Factory

  factory start  [--demo] [--config <file>]   control plane, with the worker as a separate child process
  factory serve  [--demo] [--config <file>]   control plane only
  factory worker [--demo] [--config <file>]   worker only (run it under its own service identity)
  factory add-user <name> <role> [--apps a,b] set or reset a user; the password is read from the console
  factory verify-audit                        recompute the audit hash chains

Roles: ${ROLES.join(' < ')}`;

const argv = process.argv.slice(2);
const command = argv[0];
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const demo = argv.includes('--demo');

function readPassword(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Do not echo what is typed.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (s.includes(prompt)) process.stdout.write(s);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function main(): Promise<void> {
  if (!command || command === 'help' || command === '--help') {
    console.log(USAGE);
    return;
  }
  const cfg = loadConfig({ file: flag('config'), demo });
  const store = new Store(cfg.dataDir);

  if (command === 'worker') {
    const worker = new Worker(cfg, store);
    worker.start();
    console.log(`[worker] ${worker.identity} started. Data: ${cfg.dataDir}${cfg.demo ? ' · DEMO MODE (scripted model, sample inventory)' : ''}`);
    const stop = () => {
      worker.stop();
      setTimeout(() => process.exit(0), 300);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  if (command === 'serve' || command === 'start') {
    const plane = new ControlPlane(cfg, store);
    const server = plane.listen();
    server.on('error', (e) => {
      console.error(`[control-plane] could not listen on ${cfg.host}:${cfg.port}: ${(e as Error).message}`);
      process.exit(1);
    });
    const scheme = plane.tls ? 'https' : 'http';
    console.log(`[control-plane] ${scheme}://${cfg.host}:${cfg.port}  ·  data: ${cfg.dataDir}`);
    if (!plane.tls) console.log('[control-plane] WARNING: plain HTTP. Passwords and session cookies are not protected on the network. Configure "tls" before real use.');
    if (cfg.demo) console.log('[control-plane] DEMO MODE: scripted model and sample inventory.');
    if (!cfg.allowedRoots.length) console.log('[control-plane] No allowedRoots configured: no codebase or published folder can be registered yet.');
    if (plane.users.needsSetup()) console.log(`[control-plane] First run. Open the site and create the administrator with this setup token: ${plane.users.setupToken}`);

    if (command === 'start') {
      let stopping = false;
      let restarts = 0;
      const launch = () => {
        // The worker is its own process, so a crash in a job cannot take the control plane down, and
        // in production it can instead be run as a separate service under a least-privilege identity.
        const child = spawn(process.execPath, [process.argv[1], 'worker', ...(demo ? ['--demo'] : []), ...(flag('config') ? ['--config', flag('config')!] : [])], { stdio: 'inherit' });
        child.on('exit', (code) => {
          if (stopping) return;
          restarts++;
          console.error(`[control-plane] worker exited with code ${code}; restarting in ${Math.min(30, restarts * 2)}s.`);
          setTimeout(launch, Math.min(30_000, restarts * 2000));
        });
        const stop = () => {
          stopping = true;
          child.kill();
          server.close();
          setTimeout(() => process.exit(0), 500);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      };
      launch();
    }
    return;
  }

  if (command === 'add-user') {
    const [name, role] = [argv[1], argv[2] as Role];
    if (!name || !ROLES.includes(role)) {
      console.error(USAGE);
      process.exit(2);
    }
    const password = process.env.FORGE_FACTORY_NEW_PASSWORD || (await readPassword(`Password for ${name}: `));
    const users = new Users(store, cfg.sessionMinutes);
    const u = users.upsert(name, password, role, (flag('apps') ?? '*').split(',').map((s) => s.trim()).filter(Boolean));
    console.log(`Saved user ${u.name} (${u.role}; applications: ${u.apps.join(', ')}).`);
    return;
  }

  if (command === 'verify-audit') {
    const chains = verifyAudit(store);
    for (const c of chains) console.log(`${c.ok ? 'OK    ' : 'BROKEN'} ${c.chain}: ${c.records} record(s)${c.ok ? '' : `, first broken record ${c.brokenAt}`}`);
    if (!chains.length) console.log('No audit records yet.');
    process.exit(chains.every((c) => c.ok) ? 0 : 1);
  }

  console.error(USAGE);
  process.exit(2);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
