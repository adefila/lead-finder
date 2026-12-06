import { findSiteEmails, getHtml } from '@/lib/enrich';
import type { Lead } from '@/types/lead';

// B2B leads from news about companies that just raised money or launched: a fresh raise is the best moment to rebuild a site.
// Two free sources, no key: Google News searches for "raises Series A / seed" and Hacker News "Launch HN" posts (YC companies).
// For each company the website is found (a link in the post, or the usual domain guesses checked against the page), then an email
// on that site. A company with no site or no email is dropped. Countries where a cold email to a company needs consent first are left out.

const UA = 'Mozilla/5.0 (compatible; LeadReader/1.0)';
const NEWS_QUERIES = [
  '"raises" ("Series A" OR "seed round" OR "pre-seed" OR "Series B") ("AI" OR "LLM" OR "AI agents" OR "generative AI") startup when:3d',
  '"secures" funding AI startup (platform OR software OR agents OR "AI-powered") when:3d',
  '"closes" ("seed" OR "Series A" OR "pre-seed") ("AI startup" OR "AI platform" OR "AI-native") when:3d',
];
// Consent-first countries (see places.ts): not written to from this source.
const BLOCKED_TLD = /\.(de|at|es|pt|it|ca)$/i;
const NOT_COMPANY = /^(exclusive|breaking|report|how|why|what|these|this|the|a|an|top|new|more|two|three|four|five|ten)\b/i;
const NAME_RE = /^(?:Exclusive\s*\|\s*)?([A-Z0-9][\w.&'’\-]*(?:\s+[A-Z0-9][\w.&'’\-]*){0,3})\s+(?:raises|raised|secures|secured|closes|closed|lands|bags|nabs|snags|banks|scores|completes|completed|unveils|announces|gets|picks up)\b/;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
const decode = (s: string) => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();

interface Mention { name: string; headline: string; link: string; at: string; site?: string }

async function newsMentions(): Promise<Mention[]> {
  const out: Mention[] = [];
  for (const q of NEWS_QUERIES) {
    try {
      const res = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
      if (!res.ok) continue;
      const xml = await res.text();
      for (const item of xml.split('<item>').slice(1)) {
        const title = decode((item.match(/<title>([\s\S]*?)<\/title>/) ?? [])[1] ?? '').replace(/\s+-\s+[^-]+$/, '');
        const link = decode((item.match(/<link>([\s\S]*?)<\/link>/) ?? [])[1] ?? '');
        const at = decode((item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) ?? [])[1] ?? '');
        const name = (title.match(NAME_RE) ?? [])[1]?.trim();
        if (!name || NOT_COMPANY.test(name) || name.length < 3) continue;
        out.push({ name, headline: title, link, at: at ? new Date(at).toISOString() : new Date().toISOString() });
      }
    } catch { /* one query failing is fine */ }
  }
  return out;
}

async function launchMentions(): Promise<Mention[]> {
  try {
    const res = await fetch('https://hn.algolia.com/api/v1/search_by_date?query=%22Launch%20HN%22&tags=story&hitsPerPage=60', { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return [];
    const j = await res.json() as { hits: { objectID: string; title: string; url?: string | null; story_text?: string | null; created_at: string }[] };
    const out: Mention[] = [];
    for (const h of j.hits) {
      const m = h.title.match(/^Launch HN:\s*(.+?)\s*\((YC [^)]+)\)\s*[–-]\s*(.+)$/);
      if (!m) continue;
      // The company's own site: the post's link, else the first outside link in its text.
      const links = [h.url ?? '', ...((h.story_text ?? '').match(/href="(https?:\/\/[^"]+)"/g) ?? []).map(x => x.slice(6, -1))].filter(Boolean);
      const site = links.find(u => { const host = hostOf(u); return host && !/ycombinator\.com|github\.com|twitter\.com|x\.com|linkedin\.com|youtube\.com|loom\.com|notion\.|docs\.google/.test(host); });
      out.push({ name: m[1].trim(), headline: `Launch HN (${m[2]}): ${m[1]}, ${m[3]}`, link: `https://news.ycombinator.com/item?id=${h.objectID}`, at: h.created_at, site });
    }
    return out;
  } catch { return []; }
}

// The company's site from its name: the usual domains tried together, accepted only when the page really is that company.
async function tryDomain(url: string, s: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(5000) });
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('html')) return null;
    const html = (await res.text()).slice(0, 60000);
    const head = slug(`${(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1] ?? ''} ${(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) ?? [])[1] ?? ''}`);
    if (head.includes(s) && !/for sale|domain (is )?(for sale|parked)|buy this domain/i.test(html.slice(0, 20000))) return (res.url || url).split(/[?#]/)[0];
  } catch { /* not this one */ }
  return null;
}
async function guessSite(name: string): Promise<string | null> {
  const s = slug(name);
  if (s.length < 3) return null;
  const tlds = ['com', 'io', 'ai', 'co', 'app', 'dev', 'so'];
  const found = await Promise.all(tlds.map(t => tryDomain(`https://${s}.${t}`, s)));
  return found.find(Boolean) ?? null;
}

const BAD_LOCAL = /^(noreply|no-reply|donotreply|privacy|legal|abuse|dpo|press|jobs|careers|recruit|hr|billing|invoice|security|support|help)@/i;
const pickEmail = (emails: string[]): string | null => {
  const ok = emails.filter(e => !BAD_LOCAL.test(e) && !/@[^@]*\.(example|invalid|test|localhost)$|@(acme|example|domain)\.[a-z]+$/i.test(e));
  return ok.find(e => /^(hello|hi|contact|team|founders?|info|sales|partnerships?)@/i.test(e)) ?? ok[0] ?? null;
};

export async function fetchFundingLeads(maxResolve = 70): Promise<Lead[]> {
  const [launches, news] = [await launchMentions(), await newsMentions()];
  // The two sources take turns, so one cannot use up every lookup.
  const mentions: Mention[] = [];
  for (let k = 0; k < Math.max(launches.length, news.length); k++) { if (news[k]) mentions.push(news[k]); if (launches[k]) mentions.push(launches[k]); }
  const seen = new Set<string>();
  const uniq = mentions.filter(m => { const k = slug(m.name); if (seen.has(k)) return false; seen.add(k); return true; });
  const pool = uniq.slice(0, maxResolve);
  const leads: Lead[] = [];
  // Looked up six at a time: each company needs a few page fetches, one after another would take far too long.
  for (let i = 0; i < pool.length; i += 6) {
    const done = await Promise.all(pool.slice(i, i + 6).map(async (m): Promise<Lead | null> => {
      try {
        const site = m.site ?? await guessSite(m.name);
        if (!site || BLOCKED_TLD.test(hostOf(site))) return null;
        const found = await findSiteEmails(site);
        if (!found.reachable) return null;
        const email = pickEmail(found.emails);
        if (!email || BLOCKED_TLD.test(email.split('@')[1] ?? '')) return null;
        return {
          id: `fund-${hostOf(site)}`,
          source: 'places',
          title: m.name,
          company: `${m.name} · in the news`,
          description: m.headline,
          url: m.link,
          postedAt: m.at,
          contactEmail: email,
          contactLinks: { ...found.links, website: site, segment: 'b2b', funding: m.headline },
        };
      } catch { return null; }
    }));
    leads.push(...done.filter((l): l is Lead => !!l));
  }
  return leads;
}
