import { createClient as sb } from '@supabase/supabase-js';
import type { Lead, LeadStatus } from '@/types/lead';
import { humanize } from '@/lib/compose';
import type { Profile } from '@/lib/profile';
import type { SchoolProfile } from '@/lib/school';
import type { FeedItem } from '@/lib/scholarshipfeed';
import type { Answers } from '@/lib/answers';
import type { DemoContent } from '@/lib/demo';

function db() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Missing Supabase env vars');
  return sb(url, key);
}

// Turn missing-column errors into a clear next step.
function explain(message: string): string {
  const col = message.match(/Could not find the '([a-z_]+)' column/)?.[1];
  return col ? 'Your database is missing the "' + col + '" column. Run the setup SQL in Supabase, then try again.' : message;
}

// ─── Legacy dedup (sent_jobs) ─────────────────────────────────────────────────

export async function getSentIds(days = 30): Promise<string[]> {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const ids: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data } = await db().from('sent_jobs').select('id').gte('sent_at', since).range(from, from + PAGE - 1);
    ids.push(...(data ?? []).map((r: { id: string }) => r.id).filter(id => !/^(send|lock):/.test(id)));
    if (!data || data.length < PAGE) break;
  }
  return ids;
}

// ─── Send log ────────────────────────────────────────────────────────────────
// Every email the outbox sends is also written to sent_jobs as "send:<kind>:<lead id>:<ms>".
// Counting from this log stays right when a lead is later deleted or moved back to To contact,
// which counting from the leads table does not.

export type SendKind = 'first' | 'followup';

export async function logSend(kind: SendKind, leadId: string, at = new Date()): Promise<void> {
  const { error } = await db().from('sent_jobs').insert({ id: `send:${kind}:${leadId}:${at.getTime()}`.slice(0, 250), sent_at: at.toISOString() });
  if (error) console.error('[supabase] logSend:', error.message);
}

async function countLogged(kind: SendKind, sinceIso: string): Promise<number | null> {
  const { count, error } = await db().from('sent_jobs').select('id', { count: 'exact', head: true })
    .like('id', `send:${kind}:%`).gte('sent_at', sinceIso);
  return error ? null : count ?? 0;
}

export async function sendsSince(sinceIso: string): Promise<{ kind: SendKind; leadId: string; at: string }[]> {
  const { data } = await db().from('sent_jobs').select('id, sent_at').like('id', 'send:%').gte('sent_at', sinceIso).order('sent_at');
  return (data ?? []).map((r: { id: string; sent_at: string }) => {
    const [, kind, ...rest] = r.id.split(':');
    return { kind: kind as SendKind, leadId: rest.slice(0, -1).join(':'), at: r.sent_at };
  });
}

// Only one outbox run per minute may send: the timer and "Send the next email now" can land
// together. The insert fails for the second one, so it backs off.
export async function claimOutboxRun(at = new Date(), lane = 'main'): Promise<boolean> {
  const { error } = await db().from('sent_jobs').insert({ id: `lock:outbox:${lane === 'main' ? '' : `${lane}:`}${Math.floor(at.getTime() / 60_000)}`, sent_at: at.toISOString() });
  // Old locks are no use: keep only the last day of them.
  if (!error) await db().from('sent_jobs').delete().like('id', 'lock:%').lt('sent_at', new Date(at.getTime() - 86_400_000).toISOString());
  return !error;
}

export async function markSent(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db().from('sent_jobs').upsert(ids.map(id => ({ id, sent_at: new Date().toISOString() })), { onConflict: 'id' });
}

// Takes back "already looked at" marks that start with a prefix and were made since a time (used to undo a day's marks after a failed run).
export async function unmarkSentSince(prefix: string, sinceIso: string): Promise<number> {
  const { data } = await db().from('sent_jobs').delete().like('id', `${prefix}%`).gte('sent_at', sinceIso).select('id');
  return data?.length ?? 0;
}

// ─── Leads ───────────────────────────────────────────────────────────────────

// Supabase returns at most 1000 rows per request, so anything bigger is read page by page.
const PAGE = 1000;

export async function getExistingLeadIds(): Promise<string[]> {
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const ids: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db().from('leads').select('id').gte('created_at', since)
      .order('created_at', { ascending: false }).range(from, from + PAGE - 1);
    if (error) { console.error('[supabase] getExistingLeadIds:', error); break; }
    ids.push(...(data ?? []).map((r: { id: string }) => r.id));
    if (!data || data.length < PAGE) break;
  }
  return ids;
}

export async function saveLeads(leads: Lead[]): Promise<void> {
  if (!leads.length) return;
  const rows = leads.map(l => ({
    id: l.id,
    source: l.source,
    title: l.title,
    company: l.company,
    url: l.url,
    description: l.description.slice(0, 600),
    posted_at: l.postedAt,
    score: l.score ?? 0,
    draft_email: l.proposal ?? '',
    status: 'new',
    contact_email: l.contactEmail ?? null,
    contact_name: l.contactName ?? null,
    contact_title: l.contactTitle ?? null,
    contact_phone: l.contactPhone ?? null,
    contact_links: l.contactLinks ?? null,
  }));
  const { error } = await db().from('leads').upsert(rows, { onConflict: 'id', ignoreDuplicates: true });
  if (error) console.error('[supabase] saveLeads:', error);
  else console.log(`[supabase] Saved ${leads.length} leads`);
}

// Leads saved before the title format changed read "Name — Outdated website".
const LEGACY_HEADLINE = /\s+[—–-]\s+(No website|Outdated website|Website broken)$/;

function rowToLead(r: Record<string, unknown>): Lead {
  let title = String(r.title ?? '');
  let description = String(r.description ?? '');
  const legacy = title.match(LEGACY_HEADLINE);
  if (legacy) {
    title = title.slice(0, legacy.index).trim();
    if (!description.startsWith(legacy[1])) description = `${legacy[1]}. ${description}`;
  }
  return {
    id: String(r.id),
    source: r.source as Lead['source'],
    title,
    company: String(r.company ?? ''),
    description,
    url: String(r.url ?? ''),
    postedAt: String(r.posted_at ?? ''),
    createdAt: r.created_at ? String(r.created_at) : undefined,
    score: Number(r.score ?? 0),
    proposal: humanize(String(r.draft_email ?? '')),
    status: r.status as Lead['status'],
    contactEmail: r.contact_email ? String(r.contact_email) : undefined,
    contactName: r.contact_name ? String(r.contact_name) : undefined,
    contactTitle: r.contact_title ? String(r.contact_title) : undefined,
    contactPhone: r.contact_phone ? String(r.contact_phone) : undefined,
    contactLinks: (r.contact_links as Lead['contactLinks']) ?? undefined,
    contactedAt: r.contacted_at ? String(r.contacted_at) : undefined,
    followUps: Number(r.follow_ups ?? 0),
    queuedAt: r.queued_at ? String(r.queued_at) : undefined,
    lastSentAt: r.last_sent_at ? String(r.last_sent_at) : undefined,
    sendSubject: r.send_subject ? String(r.send_subject) : undefined,
    lastMessageId: r.last_message_id ? String(r.last_message_id) : undefined,
    sendError: r.send_error ? String(r.send_error) : undefined,
    autoSequence: Boolean(r.auto_sequence),
    optedOut: Boolean(r.opted_out),
    noteOpenedAt: r.note_opened_at ? String(r.note_opened_at) : undefined,
    noteLastViewedAt: r.note_last_viewed_at ? String(r.note_last_viewed_at) : undefined,
    noteViews: Number(r.note_views ?? 0),
  };
}

// Sources no longer searched. Their old rows stay in the table (so they are never re-added) but are hidden.
const RETIRED_SOURCES = new Set(['freelancer', 'tender']);

// Every lead, newest first (or the newest `limit`), read 1000 at a time.
export async function getLeads(limit = Infinity): Promise<Lead[]> {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; from < limit; from += PAGE) {
    const to = Math.min(from + PAGE, limit) - 1;
    const { data, error } = await db()
      .from('leads')
      .select('*')
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to);
    if (error) { console.error('[supabase] getLeads:', error); break; }
    rows.push(...(data ?? []));
    if (!data || data.length < to - from + 1) break;
  }
  return rows.filter(r => !RETIRED_SOURCES.has(String(r.source))).map(rowToLead);
}

// What the outbox acts on each run: leads waiting to be sent (queued), in a follow-up sequence (approved),
// and any carrying a temporary send error (which drives the Gmail back-off). Far smaller than every lead.
export async function getOutboxLeads(): Promise<Lead[]> {
  const read = async (build: (q: ReturnType<ReturnType<typeof db>['from']>) => unknown) => {
    const rows: Record<string, unknown>[] = [];
    for (let from = 0; ; from += PAGE) {
      const q = build(db().from('leads')) as { range: (a: number, b: number) => PromiseLike<{ data: Record<string, unknown>[] | null; error: unknown }> };
      const { data, error } = await q.range(from, from + PAGE - 1);
      if (error) { console.error('[supabase] getOutboxLeads:', error); break; }
      rows.push(...(data ?? []));
      if (!data || data.length < PAGE) break;
    }
    return rows;
  };
  const [active, failing] = await Promise.all([
    read(t => t.select('*').in('status', ['queued', 'approved']).order('id', { ascending: true })),
    read(t => t.select('*').like('send_error', 'Temporary (%').order('id', { ascending: true })),
  ]);
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of [...active, ...failing]) byId.set(String(r.id), r);
  return [...byId.values()].filter(r => !RETIRED_SOURCES.has(String(r.source))).map(rowToLead);
}

// Just the ids (not the drafts and descriptions), for turning a tracked-link code back into a lead.
export async function getLeadIds(): Promise<string[]> {
  const ids: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db().from('leads').select('id, source').order('id', { ascending: true }).range(from, from + PAGE - 1);
    if (error) { console.error('[supabase] getLeadIds:', error); break; }
    for (const r of data ?? []) if (!RETIRED_SOURCES.has(String(r.source))) ids.push(String(r.id));
    if (!data || data.length < PAGE) break;
  }
  return ids;
}

// Leads whose website or email address belongs to a domain, without reading the whole table.
export async function getLeadsByDomain(domain: string): Promise<Lead[]> {
  const safe = domain.replace(/[^a-z0-9.-]/gi, '');
  if (!safe) return [];
  const { data, error } = await db().from('leads').select('*')
    .or(`contact_email.ilike.*@${safe},contact_links->>website.ilike.*${safe}*`).limit(25);
  if (error) { console.error('[supabase] getLeadsByDomain:', error); return []; }
  return (data ?? []).filter(r => !RETIRED_SOURCES.has(String(r.source))).map(rowToLead);
}

export async function getLeadById(id: string): Promise<Lead | null> {
  const { data, error } = await db().from('leads').select('*').eq('id', id).maybeSingle();
  if (error || !data) return null;
  return rowToLead(data);
}

export async function updateLeadStatus(id: string, status: LeadStatus): Promise<string | null> {
  const patch: Record<string, unknown> = { status };
  if (status === 'approved') Object.assign(patch, { contacted_at: new Date().toISOString(), follow_ups: 0 });
  if (status === 'new') Object.assign(patch, { contacted_at: null, follow_ups: 0, queued_at: null, auto_sequence: false, send_error: null });
  // Skipped, lost, won or replied: nothing more is sent to them, even if an older scheduled flag was left on.
  if (['skipped', 'lost', 'won', 'replied'].includes(status)) Object.assign(patch, { auto_sequence: false, queued_at: null });
  // Queued leads are sent by the outbox, which also runs their follow-ups.
  if (status === 'queued') Object.assign(patch, { queued_at: new Date().toISOString(), auto_sequence: true, send_error: null });
  const { error } = await db().from('leads').update(patch).eq('id', id);
  return error ? explain(error.message) : null;
}

// When the inbox was last read all the way through. A run whose check is slow or fails does not know who replied, so follow-ups wait;
// but they may still go out if the last complete check was recent (see outbox.ts).
export async function inboxCheckedAt(): Promise<Date | null> {
  const { data } = await db().from('profile').select('updated_at').eq('id', 'inboxcheck').maybeSingle();
  return data?.updated_at ? new Date(String(data.updated_at)) : null;
}

export async function saveInboxChecked(at = new Date()): Promise<void> {
  const { error } = await db().from('profile').upsert({ id: 'inboxcheck', text: '', skills: [], titles: [], years: null, source: 'inboxcheck', updated_at: at.toISOString() }, { onConflict: 'id' });
  if (error) console.error('[supabase] saveInboxChecked:', error.message);
}

// When the most recent email (first or follow-up) went out, for spacing sends apart.
export async function lastSentAt(): Promise<Date | null> {
  const { data } = await db().from('leads').select('last_sent_at').not('last_sent_at', 'is', null)
    .order('last_sent_at', { ascending: false }).limit(1).maybeSingle();
  return data?.last_sent_at ? new Date(String(data.last_sent_at)) : null;
}

// First emails only: follow-ups do not count towards the sending limits.
// Counted from the send log and from the leads table, taking the larger: the log survives
// deleted leads, and the leads table still holds sends made before the log existed.
export async function countFirstSentSince(sinceIso: string): Promise<number> {
  const logged = await countLogged('first', sinceIso);
  const { count, error } = await db().from('leads').select('id', { count: 'exact', head: true }).gte('first_sent_at', sinceIso);
  let fromLeads = count ?? 0;
  if (error) {
    // Until the first_sent_at column exists: leads whose latest email was the first one.
    const fallback = await db().from('leads').select('id', { count: 'exact', head: true })
      .gte('last_sent_at', sinceIso).eq('follow_ups', 0);
    fromLeads = fallback.count ?? 0;
  }
  return Math.max(logged ?? 0, fromLeads);
}

// Follow-ups, counted apart from the limits. Same log-or-table rule as above.
export async function countFollowUpsSince(sinceIso: string): Promise<number> {
  const logged = await countLogged('followup', sinceIso);
  const { count } = await db().from('leads').select('id', { count: 'exact', head: true })
    .gte('last_sent_at', sinceIso).gt('follow_ups', 0);
  return Math.max(logged ?? 0, count ?? 0);
}

export async function updateLead(id: string, patch: Record<string, unknown>): Promise<string | null> {
  const { error } = await db().from('leads').update(patch).eq('id', id);
  return error ? explain(error.message) : null;
}

export async function deleteLeads(ids: string[]): Promise<string | null> {
  const { error } = await db().from('leads').delete().in('id', ids);
  if (error) return explain(error.message);
  // Keep deleted leads out of future runs.
  await markSent(ids);
  return null;
}

export async function markFollowedUp(id: string): Promise<string | null> {
  const lead = await getLeadById(id);
  if (!lead) return 'Lead not found';
  const { error } = await db()
    .from('leads')
    .update({ follow_ups: (lead.followUps ?? 0) + 1, contacted_at: new Date().toISOString() })
    .eq('id', id);
  return error ? explain(error.message) : null;
}

// ─── Visit log (clicks on tracked links) ─────────────────────────────────────
// Stored in sent_jobs as "visit|<ms>|<kind>|<lead id>|<network hash>|<where>|<browser>". Used to
// spot scanners (see visitlog.ts) and to show recent clicks. Rows older than 30 days are removed.

export async function logVisitEvent(id: string, at: Date): Promise<void> {
  const { error } = await db().from('sent_jobs').insert({ id, sent_at: at.toISOString() });
  if (error) console.error('[supabase] logVisitEvent:', error.message);
  else if (Math.random() < 0.05) {
    await db().from('sent_jobs').delete().like('id', 'visit|%').lt('sent_at', new Date(at.getTime() - 30 * 86_400_000).toISOString());
  }
}

export async function recentVisitEvents(sinceIso: string): Promise<string[]> {
  const { data } = await db().from('sent_jobs').select('id').like('id', 'visit|%').gte('sent_at', sinceIso).order('sent_at');
  return (data ?? []).map((r: { id: string }) => r.id);
}

// ─── Profile (your CV text, for job matching) ─────────────────────────────────

export async function getProfile(): Promise<Profile | null> {
  const { data, error } = await db().from('profile').select('*').eq('id', 'me').maybeSingle();
  if (error) { console.error('[supabase] getProfile:', error.message); return null; }
  if (!data) return null;
  return {
    text: String(data.text ?? ''),
    skills: (data.skills as string[]) ?? [],
    titles: (data.titles as string[]) ?? [],
    years: data.years === null || data.years === undefined ? null : Number(data.years),
    source: String(data.source ?? ''),
    updatedAt: String(data.updated_at ?? ''),
  };
}

export async function saveProfile(p: Profile): Promise<string | null> {
  const { error } = await db().from('profile').upsert({
    id: 'me', text: p.text, skills: p.skills, titles: p.titles, years: p.years, source: p.source, updated_at: p.updatedAt,
  }, { onConflict: 'id' });
  return error ? (/relation .*profile|schema cache/i.test(error.message) ? 'Your database has no "profile" table yet. Run the setup SQL in Supabase, then try again.' : explain(error.message)) : null;
}

export async function deleteProfile(): Promise<void> {
  await db().from('profile').delete().eq('id', 'me');
}

// ─── School details (transcript and degree), kept as a second row in the profile table ──

export async function getSchool(): Promise<SchoolProfile | null> {
  const { data, error } = await db().from('profile').select('skills').eq('id', 'school').maybeSingle();
  if (error) { console.error('[supabase] getSchool:', error.message); return null; }
  return (data?.skills as SchoolProfile | null) ?? null;
}

export async function saveSchool(s: SchoolProfile): Promise<string | null> {
  const { error } = await db().from('profile').upsert({
    id: 'school', text: '', skills: s, titles: [], years: null, source: s.files.join(', '), updated_at: s.updatedAt,
  }, { onConflict: 'id' });
  return error ? (/relation .*profile|schema cache/i.test(error.message) ? 'Your database has no "profile" table yet. Run the setup SQL in Supabase, then try again.' : explain(error.message)) : null;
}

export async function deleteSchool(): Promise<void> {
  await db().from('profile').delete().eq('id', 'school');
}

// ─── Newly posted scholarships (third row in the profile table) ──────────────

export async function getFeed(): Promise<{ items: FeedItem[]; updatedAt: string | null }> {
  const { data, error } = await db().from('profile').select('skills, updated_at').eq('id', 'feed').maybeSingle();
  if (error || !data) return { items: [], updatedAt: null };
  return { items: (data.skills as FeedItem[]) ?? [], updatedAt: data.updated_at ? String(data.updated_at) : null };
}

export async function saveFeed(items: FeedItem[]): Promise<void> {
  const { error } = await db().from('profile').upsert({ id: 'feed', text: '', skills: items, titles: [], years: null, source: 'scholars4dev.com', updated_at: new Date().toISOString() }, { onConflict: 'id' });
  if (error) console.error('[supabase] saveFeed:', error.message);
}

// ─── Application answers (fourth row in the profile table) ───────────────────

export async function getAnswers(): Promise<Answers | null> {
  const { data, error } = await db().from('profile').select('skills').eq('id', 'answers').maybeSingle();
  if (error) { console.error('[supabase] getAnswers:', error.message); return null; }
  return (data?.skills as Answers | null) ?? null;
}

export async function saveAnswers(a: Answers): Promise<string | null> {
  const { error } = await db().from('profile').upsert({ id: 'answers', text: '', skills: a, titles: [], years: null, source: 'answers', updated_at: new Date().toISOString() }, { onConflict: 'id' });
  return error ? (/relation .*profile|schema cache/i.test(error.message) ? 'Your database has no "profile" table yet. Run the setup SQL in Supabase, then try again.' : explain(error.message)) : null;
}

// ─── Website demos, one row per lead in the profile table ────────────────────

export async function getDemo(leadId: string): Promise<DemoContent | null> {
  const { data, error } = await db().from('profile').select('skills').eq('id', `demo-${leadId}`).maybeSingle();
  if (error) { console.error('[supabase] getDemo:', error.message); return null; }
  const demo = (data?.skills as DemoContent | null) ?? null;
  // Demos saved before a field existed still open: fill what is missing with empty values.
  return demo ? { ...demo, clientLogos: demo.clientLogos ?? [], contrast: demo.contrast ?? { title: '', other: [], with: [] }, problem: demo.problem ?? { badge: 'The problem', title: '', body: '', points: [], bridge: '' } } : null;
}

export async function saveDemo(leadId: string, demo: DemoContent): Promise<string | null> {
  const { error } = await db().from('profile').upsert({ id: `demo-${leadId}`, text: '', skills: demo, titles: [], years: null, source: 'demo', updated_at: new Date().toISOString() }, { onConflict: 'id' });
  return error ? explain(error.message) : null;
}

// The translated words of the appointment-reminders demo, one row per language (see remindcopy.ts).
export async function getRemindCopy(lang: string): Promise<unknown | null> {
  const { data, error } = await db().from('profile').select('skills').eq('id', `remindcopy-${lang}`).maybeSingle();
  if (error) { console.error('[supabase] getRemindCopy:', error.message); return null; }
  return data?.skills ?? null;
}

export async function saveRemindCopy(lang: string, copy: unknown): Promise<string | null> {
  const { error } = await db().from('profile').upsert({ id: `remindcopy-${lang}`, text: '', skills: copy, titles: [], years: null, source: 'remindcopy', updated_at: new Date().toISOString() }, { onConflict: 'id' });
  return error ? explain(error.message) : null;
}

export async function deleteDemo(leadId: string): Promise<void> {
  await db().from('profile').delete().eq('id', `demo-${leadId}`);
}
