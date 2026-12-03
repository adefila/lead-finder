import * as cheerio from 'cheerio';
import { ask } from '@/lib/ai';

// Reads a B2B company's own website (the home page and up to three key pages) and asks the model what they sell, who to,
// and what one concrete thing on the site holds them back. A finding only counts when its evidence is a line that is really
// on the site: the model has to quote it, and the quote is checked here against the page text. No quote, no finding.

export interface AuditIssue { problem: string; evidence: string; fix: string; impact: number }
export interface SiteAudit {
  sells: string;
  audience: string;
  issues: AuditIssue[];       // verified findings, strongest first
  best: AuditIssue | null;
  confidence: number;         // 0-100, how solid the best finding is
  contribute: string;         // how Samuel can help, specific to them
  person: { name: string; role: string } | null; // a founder or owner named on the site, only when the text ties the name to the role
  pages: string[];
}

const UA = 'Mozilla/5.0 (compatible; SiteReader/1.0)';
const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

async function getHtml(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(9000) });
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('html')) return null;
    return (await res.text()).slice(0, 600_000);
  } catch { return null; }
}

const KEY_PAGE = /\/(about|about-us|services?|solutions?|products?|platform|pricing|case-stud|work|customers?|contact)(\/|$|\?)/i;

function readPage(html: string, url: string): { text: string; facts: string[]; links: string[] } {
  const $ = cheerio.load(html);
  const facts: string[] = [];
  const title = $('title').first().text().trim();
  if (title) facts.push(`Page title: ${title}`);
  const desc = $('meta[name="description"]').attr('content')?.trim();
  facts.push(desc ? `Meta description: ${desc}` : 'Meta description: none');
  const h1 = $('h1').toArray().map(e => $(e).text().trim()).filter(Boolean);
  facts.push(h1.length ? `H1: ${h1.slice(0, 3).join(' | ')}` : 'H1: none');
  const ctas = $('a, button').toArray().map(e => $(e).text().replace(/\s+/g, ' ').trim()).filter(t => t.length > 2 && t.length < 40 && /(contact|book|demo|quote|get started|talk|call|request|schedule|buy|trial|sign up|pricing|learn more|read more|submit)/i.test(t));
  facts.push(`Buttons and links that ask for action: ${[...new Set(ctas)].slice(0, 8).join(' | ') || 'none found'}`);
  facts.push(`Forms on the page: ${$('form').length}`);
  const year = (html.match(/(?:©|&copy;|copyright)[^<]{0,40}?(20\d\d)/i) ?? [])[1];
  if (year) facts.push(`Copyright year in the footer: ${year}`);
  if (!$('meta[name="viewport"]').length) facts.push('No mobile viewport tag');
  const imgs = $('img').toArray(); const noAlt = imgs.filter(e => !($(e).attr('alt') ?? '').trim()).length;
  if (imgs.length) facts.push(`Images without alt text: ${noAlt} of ${imgs.length}`);
  $('script, style, noscript, svg, iframe').remove();
  const parts: string[] = [];
  $('h1, h2, h3, p, li, blockquote, figcaption, button, a').each((_, e) => {
    const t = $(e).text().replace(/\s+/g, ' ').trim();
    if (t.length > 2 && t.length < 400) parts.push(t);
  });
  const text = [...new Set(parts)].join('\n');
  let host = ''; try { host = new URL(url).hostname; } catch { /* ignore */ }
  const links = [...new Set($('a[href]').toArray().map(e => { try { return new URL($(e).attr('href')!, url).toString().split('#')[0]; } catch { return ''; } })
    .filter(u => { try { return new URL(u).hostname === host && KEY_PAGE.test(new URL(u).pathname + '/'); } catch { return false; } }))];
  return { text, facts, links };
}

export interface SiteRead { text: string; facts: string[]; pages: string[] }

export async function readSite(website: string): Promise<SiteRead | null> {
  const home = await getHtml(website);
  if (!home) return null;
  const first = readPage(home, website);
  const pages = [website];
  let text = `PAGE ${website}\n${first.text}`;
  const facts = [...first.facts];
  for (const link of first.links.slice(0, 3)) {
    const html = await getHtml(link);
    if (!html) continue;
    const p = readPage(html, link);
    pages.push(link);
    text += `\n\nPAGE ${link}\n${p.text}`;
  }
  return { text: text.slice(0, 9000), facts, pages };
}

const PROMPT = `You are reading a B2B company's website on behalf of Samuel Adefila, a web designer and developer (Framer and Next.js, CMS the team can edit, analytics on forms, redirects that protect search traffic) who rebuilds company websites for founders and business owners.

Below is what the site says (its text, and some measured facts). Work out:
1. what the company sells and to whom;
2. up to 3 concrete problems on THIS site that cost them enquiries or trust, each with the evidence;
3. how Samuel could contribute, in one specific sentence about them;
4. the founder, CEO, managing director or owner, but ONLY if the text clearly ties a name to that role ("founded by", "CEO", "Managing Director"); otherwise null.

Rules, all strict:
- A problem must be something visible in the text or facts below. "evidence" must be an exact quote copied from the page text or one of the measured facts, word for word, so it can be checked. If you cannot quote it, do not list it.
- Be specific to this company: not "the site looks dated" or "improve your brand". Good: "the home page headline says 'Innovative solutions for modern businesses' and never says what they sell", "the only action on the page is a Contact link in the footer", "no customer names, numbers or case studies anywhere".
- "fix" is one concrete change, in a sentence.
- "impact" is 0-100: how much this likely costs them.
- "confidence" is 0-100: how solid your best finding is. Below 60 if the evidence is weak or it could be a normal choice.
- No flattery, no invented facts, nothing about their business you cannot see below.

Return ONLY JSON: {"sells":"","audience":"","issues":[{"problem":"","evidence":"","fix":"","impact":0}],"contribute":"","person":{"name":"","role":""} or null,"confidence":0}`;

export async function auditSite(name: string, website: string): Promise<SiteAudit | null> {
  const read = await readSite(website);
  if (!read || read.text.length < 200) return null;
  const raw = await ask(`${PROMPT}\n\nCompany: ${name}\nWebsite: ${website}\n\nMEASURED FACTS\n${read.facts.join('\n')}\n\nSITE TEXT\n${read.text}`, { maxTokens: 1500, json: true });
  let parsed: { sells?: string; audience?: string; issues?: AuditIssue[]; contribute?: string; confidence?: number; person?: { name?: string; role?: string } | null };
  try { parsed = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? ''); } catch { return null; }
  const haystack = norm(`${read.facts.join('\n')}\n${read.text}`);
  const issues = (parsed.issues ?? [])
    .filter(i => i?.problem && i.evidence && i.fix)
    .map(i => ({ problem: String(i.problem).trim(), evidence: String(i.evidence).trim().replace(/^["'“]|["'”]$/g, ''), fix: String(i.fix).trim(), impact: Math.max(0, Math.min(100, Number(i.impact) || 0)) }))
    // The quote has to be on the site (a fact line counts too).
    .filter(i => i.evidence.length >= 8 && haystack.includes(norm(i.evidence)))
    .sort((a, b) => b.impact - a.impact);
  const best = issues[0] ?? null;
  const confidence = best ? Math.max(0, Math.min(100, Math.round(Number(parsed.confidence) || 0))) : 0;
  const pn = String(parsed.person?.name ?? '').trim();
  const person = pn && pn.length < 60 && haystack.includes(norm(pn)) ? { name: pn, role: String(parsed.person?.role ?? '').trim() } : null;
  return { person, sells: String(parsed.sells ?? '').trim(), audience: String(parsed.audience ?? '').trim(), issues, best, confidence, contribute: String(parsed.contribute ?? '').trim(), pages: read.pages };
}
