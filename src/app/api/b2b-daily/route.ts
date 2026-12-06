import { NextRequest, NextResponse } from 'next/server';
import { isAllowed } from '@/lib/session';
import { fetchPlacesLeads } from '@/lib/places';
import { fetchCompaniesHouseLeads } from '@/lib/companies';
import { fetchFundingLeads } from '@/lib/fundingleads';
import { getExistingLeadIds, getLeads, getSentIds, markSent, saveLeads, unmarkSentSince } from '@/lib/supabase';
import { notes, provider } from '@/lib/ai';
import { auditSite, lastFail } from '@/lib/siteaudit';
import { draftFromAudit } from '@/lib/b2bdraft';
import type { Lead } from '@/types/lead';

// The daily B2B run: at most B2B_DAILY_CAP (8) leads a day, each one backed by something checked on its own website.
// Find B2B companies with a site and an email, read each site, keep only a finding whose quote is really on the page and
// whose confidence is high enough, write the email from that finding, and leave it in To contact for you to approve.
// Nothing is queued or sent here. ?dry=1 shows what it would do and saves nothing.
export const maxDuration = 800;
export const dynamic = 'force-dynamic';

const CAP = Number(process.env.B2B_DAILY_CAP ?? 8);
const AUDIT_BUDGET = Number(process.env.B2B_AUDIT_BUDGET ?? 40);
const MIN_CONFIDENCE = Number(process.env.B2B_MIN_CONFIDENCE ?? 55);
const hostOf = (u?: string) => { try { return u ? new URL(u).hostname.replace(/^www\./, '').toLowerCase() : null; } catch { return null; } };

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!(await isAllowed(req))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (provider() === 'none') return NextResponse.json({ skipped: 'No AI is configured (Workers AI binding, GEMINI_API_KEY or ANTHROPIC_API_KEY).' });

  const dry = req.nextUrl.searchParams.get('dry') === '1';
  // A paused run still allows a dry run (it saves nothing), so it can be tried before it is switched on.
  if (process.env.B2B_PAUSED === 'true' && !dry) return NextResponse.json({ skipped: 'The daily B2B run is paused (B2B_PAUSED)' });
  const cap = Math.min(CAP, Number(req.nextUrl.searchParams.get('limit') ?? CAP));
  const start = Date.now();
  const deadline = start + 11 * 60_000;

  const existing = await getLeads();
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  // ?reset=1 takes back today's "already looked at" marks, for after a run that marked companies without producing drafts.
  const unmarked = req.nextUrl.searchParams.get('reset') === '1' ? await unmarkSentSince('fund-', dayStart.toISOString()) : 0;
  const doneToday = existing.filter(l => l.contactLinks?.audited && Date.parse(l.contactLinks.audited) >= dayStart.getTime()).length;
  const need = cap - doneToday;
  if (need <= 0) return NextResponse.json({ skipped: `Already made ${doneToday} today (cap ${cap})` });

  // Where the day's companies come from: B2B_SOURCES, default "funding" (companies in the news for a raise or a launch). Add "places" and "companies" to include those searches too.
  const sources = (process.env.B2B_SOURCES ?? 'funding').split(/[,\s|]+/);
  const [funding, places, companies] = await Promise.all([
    sources.includes('funding') ? fetchFundingLeads().catch(() => [] as Lead[]) : [],
    sources.includes('places') ? fetchPlacesLeads().catch(() => [] as Lead[]) : [],
    sources.includes('companies') ? fetchCompaniesHouseLeads().catch(() => [] as Lead[]) : [],
  ]);
  const [sentIds, existingIds] = await Promise.all([getSentIds(365), getExistingLeadIds()]);
  const known = new Set([...sentIds, ...existingIds]);
  const hosts = new Set(existing.map(l => hostOf(l.contactLinks?.website)).filter(Boolean) as string[]);
  const emails = new Set(existing.map(l => l.contactEmail?.toLowerCase()).filter(Boolean) as string[]);
  const found = funding.length + places.length + companies.length;
  const candidates = [...funding, ...places, ...companies].filter(l => {
    if (l.contactLinks?.segment !== 'b2b' || !l.contactEmail || !l.contactLinks?.website || known.has(l.id)) return false;
    const h = hostOf(l.contactLinks.website), e = l.contactEmail.toLowerCase();
    if ((h && hosts.has(h)) || emails.has(e)) return false;
    if (h) hosts.add(h); emails.add(e);
    return true;
  });

  const audited: string[] = [];
  const kept: { lead: Lead; audit: NonNullable<Awaited<ReturnType<typeof auditSite>>> }[] = [];
  const rejected: { name: string; why: string }[] = [];
  // A company whose audit failed because the AI failed is not marked as looked at, so it is tried again; three AI failures in a row stop the run.
  const failed = new Set<string>();
  let streak = 0;
  for (const lead of candidates.slice(0, AUDIT_BUDGET)) {
    if (Date.now() > deadline - 120_000 || kept.length >= need * 2 || streak >= 3) break;
    audited.push(lead.id);
    try {
      const audit = await auditSite(lead.title, lead.contactLinks!.website!);
      streak = 0;
      if (!audit) { rejected.push({ name: lead.title, why: `skipped: ${lastFail}` }); continue; }
      if (!audit.best) { rejected.push({ name: lead.title, why: `model named ${audit.rawIssues} problems, none matched a line on the page` }); continue; }
      if (audit.confidence < MIN_CONFIDENCE) { rejected.push({ name: lead.title, why: `confidence ${audit.confidence} | ${audit.best.theme}: ${audit.best.problem} | "${audit.best.evidence.slice(0, 110)}" | fix: ${audit.best.fix.slice(0, 110)}` }); continue; }
      kept.push({ lead, audit });
    } catch (e) {
      failed.add(lead.id); streak++;
      rejected.push({ name: lead.title, why: String((e as Error).message).slice(0, 80) });
      if (/No AI is configured|rate limited/i.test(String((e as Error).message))) break;
    }
  }
  kept.sort((a, b) => (b.audit.confidence + b.audit.best!.impact / 2) - (a.audit.confidence + a.audit.best!.impact / 2));
  // No two emails on the same day make the same point more than twice, so the batch never reads like one template.
  const perTheme = new Map<string, number>();
  const varied = kept.filter(k => { const t = k.audit.best!.theme; const n = perTheme.get(t) ?? 0; if (n >= (t === 'message' ? 99 : 2)) return false; perTheme.set(t, n + 1); return true; });

  const out: Lead[] = [];
  const preview: unknown[] = [];
  for (const { lead, audit } of varied.slice(0, need)) {
    if (Date.now() > deadline) break;
    const draft = await draftFromAudit(lead.title, audit, false, lead.contactLinks?.funding).catch(() => null);
    if (!draft) { rejected.push({ name: lead.title, why: 'draft did not pass the checks' }); continue; }
    const best = audit.best!;
    const why = `Why this lead (checked on their site): ${best.problem}. ${best.kind === 'quote' ? `Their words: "${best.evidence}".` : best.observation} The change: ${best.fix}. ${audit.sells ? `They sell: ${audit.sells}.` : ''}`;
    out.push({
      ...lead,
      score: audit.confidence,
      proposal: draft,
      status: 'new',
      description: `${why}\n\n${lead.description ?? ''}`.trim(),
      ...(audit.person ? { contactName: audit.person.name, contactTitle: audit.person.role } : {}),
      contactLinks: { ...lead.contactLinks, segment: 'b2b', audited: new Date().toISOString() },
    });
    preview.push({ company: lead.title, kind: best.kind, theme: best.theme, confidence: audit.confidence, problem: best.problem, evidence: best.evidence, fix: best.fix, draft });
  }

  if (!dry) {
    if (out.length) await saveLeads(out);
    // Every company looked at is marked, so a rejected one is not read again tomorrow.
    await markSent(audited.filter(id => !failed.has(id)));
  }
  return NextResponse.json({
    dry, provider: provider(), cap, doneToday, found, unmarked, failedAudits: failed.size, candidates: candidates.length, audited: audited.length, kept: kept.length, saved: dry ? 0 : out.length,
    seconds: Math.round((Date.now() - start) / 1000), rejected: rejected.slice(0, 25), ...(dry ? { aiNotes: notes } : {}), ...(dry ? { preview } : {}),
  });
}
