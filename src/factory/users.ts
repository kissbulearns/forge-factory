import * as crypto from 'node:crypto';
import { Store } from './store';

export const ROLES = ['viewer', 'investigator', 'developer', 'releaser', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const rank = (r: string): number => ROLES.indexOf(r as Role);
export const atLeast = (role: string, needed: Role): boolean => rank(role) >= rank(needed);

export interface User {
  name: string;
  role: Role;
  /** Application IDs this user may see and act on. ['*'] means all. */
  apps: string[];
  salt: string;
  hash: string;
  createdAt: string;
  disabled?: boolean;
}

export interface Session {
  id: string;
  user: string;
  csrf: string;
  expiresAt: number;
}

const scrypt = (password: string, salt: string): string =>
  crypto.scryptSync(password.normalize('NFKC'), Buffer.from(salt, 'hex'), 64, { N: 16384, r: 8, p: 1 }).toString('hex');

export function passwordProblem(password: unknown): string | undefined {
  if (typeof password !== 'string' || password.length < 12) return 'The password must be at least 12 characters.';
  if (password.length > 200) return 'The password is too long.';
  return undefined;
}

export class Users {
  private readonly sessions = new Map<string, Session>();
  private readonly failures = new Map<string, { count: number; until: number }>();
  /** Printed to the console on first start; whoever holds it creates the first administrator. */
  readonly setupToken: string;

  constructor(
    private readonly store: Store,
    private readonly sessionMinutes: number,
  ) {
    this.setupToken = process.env.FORGE_FACTORY_SETUP_TOKEN || crypto.randomBytes(9).toString('base64url');
  }

  all(): User[] {
    return this.store.readJson<User[]>('users.json', []);
  }

  get(name: string): User | undefined {
    return this.all().find((u) => u.name.toLowerCase() === String(name).toLowerCase());
  }

  needsSetup(): boolean {
    return this.all().length === 0;
  }

  upsert(name: string, password: string | undefined, role: Role, apps: string[]): User {
    if (!/^[A-Za-z0-9._-]{2,40}$/.test(name)) throw new Error('User names are 2-40 letters, digits, dots, dashes or underscores.');
    if (!ROLES.includes(role)) throw new Error(`Unknown role "${role}".`);
    const all = this.all();
    const existing = all.find((u) => u.name.toLowerCase() === name.toLowerCase());
    if (!existing && !password) throw new Error('A new user needs a password.');
    if (password) {
      const problem = passwordProblem(password);
      if (problem) throw new Error(problem);
    }
    const salt = password ? crypto.randomBytes(16).toString('hex') : existing!.salt;
    const user: User = {
      name: existing?.name ?? name,
      role,
      apps: apps.length ? apps : ['*'],
      salt,
      hash: password ? scrypt(password, salt) : existing!.hash,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.store.writeJson('users.json', [...all.filter((u) => u !== existing), user]);
    return user;
  }

  remove(name: string): void {
    this.store.writeJson('users.json', this.all().filter((u) => u.name.toLowerCase() !== name.toLowerCase()));
    for (const [id, s] of this.sessions) if (s.user.toLowerCase() === name.toLowerCase()) this.sessions.delete(id);
  }

  /** Returns a session, or a reason. Five failures lock the name and the address for a growing interval. */
  login(name: string, password: string, address: string): { session?: Session; error?: string; retryAfter?: number } {
    const keys = [`u:${String(name).toLowerCase()}`, `a:${address}`];
    const t = Date.now();
    for (const k of keys) {
      const f = this.failures.get(k);
      if (f && f.until > t) return { error: 'Too many failed attempts. Try again later.', retryAfter: Math.ceil((f.until - t) / 1000) };
    }
    const user = this.get(name);
    // Hash even for an unknown user so the response time does not reveal which names exist.
    const candidate = scrypt(String(password ?? ''), user?.salt ?? '00'.repeat(16));
    const ok = !!user && !user.disabled && crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(user.hash, 'hex'));
    if (!ok) {
      for (const k of keys) {
        const f = this.failures.get(k) ?? { count: 0, until: 0 };
        f.count++;
        if (f.count >= 5) f.until = t + Math.min(15 * 60_000, 30_000 * 2 ** (f.count - 5));
        this.failures.set(k, f);
      }
      return { error: 'The user name or password is not right.' };
    }
    for (const k of keys) this.failures.delete(k);
    const session: Session = {
      id: crypto.randomBytes(32).toString('base64url'),
      user: user!.name,
      csrf: crypto.randomBytes(18).toString('base64url'),
      expiresAt: t + this.sessionMinutes * 60_000,
    };
    this.sessions.set(session.id, session);
    return { session };
  }

  /** Looks up a live session and slides its expiry. */
  session(id: string | undefined): { session: Session; user: User } | undefined {
    if (!id) return undefined;
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (s.expiresAt < Date.now()) {
      this.sessions.delete(id);
      return undefined;
    }
    const user = this.get(s.user);
    if (!user || user.disabled) return undefined;
    s.expiresAt = Date.now() + this.sessionMinutes * 60_000;
    return { session: s, user };
  }

  logout(id: string | undefined): void {
    if (id) this.sessions.delete(id);
  }
}

export const canSeeApp = (user: Pick<User, 'apps' | 'role'>, appId: string | undefined): boolean =>
  user.role === 'admin' || user.apps.includes('*') || (!!appId && user.apps.includes(appId));
