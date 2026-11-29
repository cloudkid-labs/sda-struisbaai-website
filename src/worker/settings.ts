/// <reference types="@cloudflare/workers-types" />

import { allowedFrom, isAdmin, isAdminOnlyEmail, isSuperAdmin, senders } from './auth';
import { audit, keepHistory, readHeads, readJson, writeJson } from './cmsStore';
import { currentVerified, destinationsConfigured, readVerified, type DestinationsEnv } from './destinations';
import type { AuditChange } from '../lib/cms/auditDiff';
import { normEmail, validateSettings, type MailSettings, type MemberProfile, type SettingsOptions } from '../lib/mailSettings';

/**
 * The Settings tab's storage and its one seam into the rest of the Worker
 * (C-71). Saved settings live in the CMS bucket; `withSettings` lays them
 * over the wrangler vars they replace, so every existing check (sign-in,
 * send-as, visibility, routing, notifications) reads them unchanged:
 *
 *   members  → BOARD_ALLOWED_EMAILS, BOARD_SEND_AS
 *   routes   → MAIL_ROUTES
 *   notify   → CONTACT_EMAIL_TO
 *
 * Nothing saved yet: the vars are the settings, exactly as before.
 */

export type SettingsEnv = DestinationsEnv & {
  MAIL_ROUTES?: Record<string, string>;
  CONTACT_EMAIL_TO?: string;
  CONTACT_EMAIL_FROM?: string;
  MAIL_FORWARD_TO?: string;
  MAIL_ARCHIVE_TO?: string;
};

export const SETTINGS_KEY = 'settings/mail.json';
export type SettingsDoc = { rev: number; settings: MailSettings; updatedBy: string; updatedAt: string };

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map(normEmail)
    .filter(Boolean);

/** Deploy config's admins, before the overlay widened BOARD_ADMIN_EMAILS. */
const superAdmins = (env: SettingsEnv) => list(env.BOARD_SUPER_ADMIN_EMAILS ?? env.BOARD_ADMIN_EMAILS);

/**
 * What settings may choose from — deploy config, never editable here, plus
 * the addresses verified in Cloudflare since (`verified`, C-72), which only
 * inbound routes may use.
 */
export function settingsOptions(env: SettingsEnv, verified: string[] = []): SettingsOptions {
  const destinations = list(env.MAIL_DESTINATIONS);
  return {
    superAdmins: superAdmins(env),
    senders: [...senders(env)].filter((a) => !isAdminOnlyEmail(env, a)),
    destinations,
    routeDestinations: [...new Set([...destinations, ...verified])],
    domain: normEmail(env.CONTACT_EMAIL_FROM).split('@')[1] || 'sdatygerberg.co.za',
    forwardTo: normEmail(env.MAIL_FORWARD_TO),
    archive: normEmail(env.MAIL_ARCHIVE_TO),
  };
}

/** The settings the vars describe — what the tab shows before the first save. */
export function settingsFromConfig(env: SettingsEnv): MailSettings {
  const admins = new Set(superAdmins(env));
  const regular = new Set(settingsOptions(env).senders);
  return {
    members: list(env.BOARD_ALLOWED_EMAILS)
      .filter((email, i, all) => !admins.has(email) && all.indexOf(email) === i)
      .map((email) => ({ email, sendAs: allowedFrom(env, email).filter((a) => regular.has(a)).sort() })),
    routes: Object.entries(env.MAIL_ROUTES ?? {}).map(([address, to]) => ({ address: normEmail(address), to: normEmail(to) })),
    notify: list(env.CONTACT_EMAIL_TO).sort(),
    profiles: [],
  };
}

export async function readSettings(bucket: R2Bucket): Promise<{ doc: SettingsDoc; etag: string } | null> {
  const hit = await readJson<SettingsDoc>(bucket, SETTINGS_KEY);
  return hit ? { doc: hit.value, etag: hit.etag } : null;
}

/**
 * The vars with saved settings laid over them. Anything the deploy config no
 * longer allows (a destination or sender since removed) is dropped here, not
 * trusted because it once validated; with nothing left to notify, the var's
 * recipients stand.
 */
export function applySettings<E extends SettingsEnv>(env: E, s: MailSettings, verified: string[] = []): E {
  const o = settingsOptions(env, verified);
  const regular = new Set(o.senders);
  const dest = new Set(o.destinations);
  const routeDest = new Set(o.routeDestinations);
  const supers = o.superAdmins;
  const members = s.members.filter((m) => m.email && !supers.includes(m.email));
  const notify = s.notify.filter((a) => dest.has(a) && a !== o.archive);
  return {
    ...env,
    BOARD_SUPER_ADMIN_EMAILS: supers.join(','),
    BOARD_ADMIN_EMAILS: [...supers, ...members.filter((m) => m.admin).map((m) => m.email)].join(','),
    BOARD_ALLOWED_EMAILS: members.map((m) => m.email).join(','),
    // An entry with no addresses fences that member to nothing (fail closed).
    BOARD_SEND_AS: members.map((m) => `${m.email}=${m.sendAs.filter((a) => regular.has(a)).join(',')}`).join(';'),
    MAIL_ROUTES: Object.fromEntries(
      s.routes.filter((r) => routeDest.has(r.to) && r.address.endsWith(`@${o.domain}`) && r.address !== o.archive).map((r) => [r.address, r.to]),
    ),
    CONTACT_EMAIL_TO: notify.length ? notify.join(',') : env.CONTACT_EMAIL_TO,
  };
}

/**
 * Env for one request or one inbound mail. A failed read falls back to the
 * vars — the settings can make the site stricter or looser, never broken.
 */
export async function withSettings<E extends SettingsEnv>(env: E): Promise<E> {
  if (!env.CMS) return env;
  try {
    const [hit, verified] = await Promise.all([readSettings(env.CMS), readVerified(env.CMS)]);
    return hit ? applySettings(env, hit.doc.settings, verified) : env;
  } catch {
    console.error('settings: read FAILED, using wrangler vars');
    return env;
  }
}

function json(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** One audit line per save: who was added, removed or changed, by address. */
export function diffSettings(before: MailSettings, after: MailSettings): AuditChange[] {
  const changes: AuditChange[] = [];
  const byEmail = new Map(before.members.map((m) => [m.email, m]));
  const nowEmail = new Set(after.members.map((m) => m.email));
  for (const m of after.members) {
    const old = byEmail.get(m.email);
    if (!old) changes.push({ op: 'added', label: m.email });
    else {
      const fields = [
        ...(old.sendAs.join() !== m.sendAs.join() ? ['sendAs'] : []),
        ...(Boolean(old.admin) !== Boolean(m.admin) ? ['admin'] : []),
      ];
      if (fields.length) changes.push({ op: 'edited', label: m.email, fields });
    }
  }
  for (const m of before.members) if (!nowEmail.has(m.email)) changes.push({ op: 'removed', label: m.email });
  const routeTo = new Map(before.routes.map((r) => [r.address, r.to]));
  const nowRoute = new Set(after.routes.map((r) => r.address));
  for (const r of after.routes) {
    const old = routeTo.get(r.address);
    if (old === undefined) changes.push({ op: 'added', label: `${r.address} → ${r.to}` });
    else if (old !== r.to) changes.push({ op: 'edited', label: `${r.address} → ${r.to}`, fields: ['to'], from: `${r.address} → ${old}` });
  }
  for (const r of before.routes) if (!nowRoute.has(r.address)) changes.push({ op: 'removed', label: `${r.address} → ${r.to}` });
  if (before.notify.join() !== after.notify.join()) changes.push({ op: 'edited', label: after.notify.join(', '), fields: ['notify'] });
  const who = (p?: { head?: string; name?: string; photo?: string }) =>
    p ? (p.head ? `head:${p.head}` : `name:${p.name}|${p.photo ?? ''}`) : '';
  const was = new Map((before.profiles ?? []).map((p) => [p.email, p]));
  const now = new Map((after.profiles ?? []).map((p) => [p.email, p]));
  for (const email of new Set([...was.keys(), ...now.keys()])) {
    if (who(was.get(email)) !== who(now.get(email))) changes.push({ op: 'edited', label: email, fields: ['name'] });
  }
  return changes;
}

/**
 * GET/PUT /api/cms/settings — admins only. GET answers the settings in force
 * (saved, or from config) and what they may choose from; PUT `{ rev,
 * settings }` validates, writes against the read rev, keeps the previous
 * version, and audits what changed.
 */
export async function settingsRoute(
  request: Request,
  env: SettingsEnv,
  g: { email: string; bucket: R2Bucket },
  body: () => Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }>,
): Promise<Response> {
  if (!isAdmin(env, g.email)) return json({ ok: false, outcome: 'forbidden' }, 403);
  const options = settingsOptions(env, await currentVerified(env, g.bucket));
  // Whether this admin sees Settings → Email settings → Destination addresses.
  const manageDestinations = isSuperAdmin(env, g.email) && destinationsConfigured(env);
  const current = await readSettings(g.bucket);
  const inForce = current?.doc.settings ?? settingsFromConfig(env);
  if (request.method === 'GET') {
    // The department heads a profile picture can come from.
    const { doc: heads } = await readHeads(g.bucket);
    return json(
      {
        ok: true,
        rev: current?.doc.rev ?? 0,
        source: current ? 'saved' : 'config',
        settings: { ...inForce, profiles: inForce.profiles ?? [] },
        options,
        manageDestinations,
        heads: heads.items.map((h) => ({ id: h.id, name: h.name, photo: h.photo?.src ?? null })),
        updatedBy: current?.doc.updatedBy ?? null,
        updatedAt: current?.doc.updatedAt ?? null,
      },
      200,
    );
  }
  if (request.method !== 'PUT') return json({ ok: false, outcome: 'invalid', errors: ['method'] }, 405);
  const read = await body();
  if (!read.ok) return read.response;
  const rev = current?.doc.rev ?? 0;
  if (read.body.rev !== rev) return json({ ok: false, outcome: 'conflict', rev }, 409);
  const checked = validateSettings(read.body.settings, options);
  if (!checked.ok) return json({ ok: false, outcome: 'invalid', errors: checked.errors }, 400);
  const next: SettingsDoc = { rev: rev + 1, settings: checked.value, updatedBy: g.email, updatedAt: new Date().toISOString() };
  if (!(await writeJson(g.bucket, SETTINGS_KEY, next, current?.etag ?? null))) {
    return json({ ok: false, outcome: 'conflict', rev }, 409);
  }
  if (current) await keepHistory(g.bucket, 'settings', current.doc);
  const changes = diffSettings(inForce, next.settings);
  if (changes.length) await audit(g.bucket, { by: g.email, action: 'settings.save', target: 'settings', changes });
  return json({ ok: true, rev: next.rev, source: 'saved', settings: next.settings, options, manageDestinations, updatedBy: next.updatedBy, updatedAt: next.updatedAt }, 200);
}

/**
 * Every address mail is delivered to now: the deploy config's destinations,
 * forward and archive, the routes and notifications in force, and what saved
 * settings name (even where the overlay dropped it). Settings → Destination
 * addresses will not remove any of these (C-72).
 */
export async function destinationsInUse(env: SettingsEnv, bucket: R2Bucket): Promise<Set<string>> {
  const saved = await readSettings(bucket);
  return new Set(
    [
      ...list(env.MAIL_DESTINATIONS),
      normEmail(env.MAIL_FORWARD_TO),
      normEmail(env.MAIL_ARCHIVE_TO),
      ...list(env.CONTACT_EMAIL_TO),
      ...Object.values(env.MAIL_ROUTES ?? {}).map(normEmail),
      ...(saved?.doc.settings.routes ?? []).map((r) => r.to),
      ...(saved?.doc.settings.notify ?? []),
    ].filter(Boolean),
  );
}

/**
 * GET /api/cms/profile — who the signed-in member is: the name and headshot
 * of the department head Settings links them to, or the name typed in for a
 * board member with no HOD position. Where Settings names neither, the Google
 * profile from the session stands in; with no picture at all the page shows
 * the default avatar, as a head without a photo does.
 */
export async function profileRoute(
  request: Request,
  g: { email: string; name?: string; picture?: string; bucket: R2Bucket },
): Promise<Response> {
  if (request.method !== 'GET') return json({ ok: false, outcome: 'invalid', errors: ['method'] }, 405);
  const saved = await readSettings(g.bucket);
  const profile = saved?.doc.settings.profiles?.find((p) => p.email === g.email);
  // Settings first, then the Google identity the session signed in with.
  const session: Pick<MemberProfile, 'name' | 'picture'> = { name: g.name || null, picture: g.picture || null };
  if (!profile?.head) {
    return json({ ok: true, email: g.email, ...session, name: profile?.name ?? session.name, photo: profile?.photo ?? session.picture }, 200);
  }
  const { doc } = await readHeads(g.bucket);
  const hit = doc.items.find((h) => h.id === profile.head);
  return json({ ok: true, email: g.email, ...session, name: hit?.name ?? session.name, photo: hit?.photo?.src ?? session.picture }, 200);
}
