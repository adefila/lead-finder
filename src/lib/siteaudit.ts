import * as cheerio from 'cheerio';
import { ask } from '@/lib/ai';

// Reads a B2B company's own website (the home page and up to three key pages) and works out one concrete thing on it that costs them enquiries.
// Two kinds of finding, both checked in code, never taken on trust from the model:
//  - "quote": the model points at a line that is really on the site (a vague headline, a claim with nothing behind it). The quote must be found in the page text.
//  - "fact": something the code measured itself (no enquiry form on any page read, no customer names or numbers anywhere, no mobile layout setting).
// A finding with neither is dropped. The measured-facts lines are context for the model only and are never quoted to the owner.

export interface AuditIssue { kind: 'quote' | 'fact'; theme: string; problem: string; evidence: string; observation: string; fix: string; impact: number }
export interface SiteAudit {
  sells: string;
  audience: string;
  issues: AuditIssue[];       // verified findings, strongest first
  best: AuditIssue | null;
  confidence: number;         // 0-100, how solid the best finding is
  contribute: string;         // how Samuel can help, specific to them
  person: { name: string; role: string } | null; // a founder or owner named on the site, only when the text ties the name to the role
  pages: string[];
  rawIssues: number;          // how many problems the model named, before they were checked against the page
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
// Cookie banners and menus are not what the company says about itself.
const NOISE = /cookie|consent|accept all|privacy policy|skip to (main )?content|all rights reserved|^menu$|^home$/i;

function readPage(html: string, url: string): { text: string; facts: string[]; links: string[]; forms: number; viewport: boolean } {
  const $ = cheerio.load(html);
  const facts: string[] = [];
  const title = $('title').first().text().trim();
  if (title) facts.push(`Page title: ${title}`);
  const desc = $('meta[name="description"]').attr('content')?.trim();
  facts.push(desc ? `Meta description: ${desc}` : 'Meta description: none');
  const h1 = $('h1').toArray().map(e => $(e).text().trim()).filter(Boolean);
  facts.push(h1.length ? `H1: ${h1.slice(0, 3).join(' | ')}` : 'H1: none');
  const forms = $('form').length;
  const viewport = !!$('meta[name="viewport"]').length;
  $('script, style, noscript, svg, iframe, nav, footer, [class*="cookie" i], [id*="cookie" i], [class*="consent" i]').remove();
  const parts: string[] = [];
  $('h1, h2, h3, p, li, blockquote, figcaption').each((_, e) => {
    const t = $(e).text().replace(/\s+/g, ' ').trim();
    if (t.length > 12 && t.length < 400 && !NOISE.test(t)) parts.push(t);
  });
  const text = [...new Set(parts)].join('\n');
  let host = ''; try { host = new URL(url).hostname; } catch { /* ignore */ }
  const links = [...new Set($('a[href]').toArray().map(e => { try { return new URL($(e).attr('href')!, url).toString().split('#')[0]; } catch { return ''; } })
    .filter(u => { try { return new URL(u).hostname === host && KEY_PAGE.test(new URL(u).pathname + '/'); } catch { return false; } }))];
  return { text, facts, links, forms, viewport };
}

export interface SiteRead { text: string; facts: string[]; pages: string[]; forms: number; viewport: boolean }

export async function readSite(website: string): Promise<SiteRead | null> {
  const home = await getHtml(website);
  if (!home) return null;
  const first = readPage(home, website);
  const pages = [website];
  let text = `PAGE ${website}\n${first.text}`;
  let forms = first.forms;
  for (const link of first.links.slice(0, 3)) {
    const html = await getHtml(link);
    if (!html) continue;
    const p = readPage(html, link);
    pages.push(link);
    forms += p.forms;
    text += `\n\nPAGE ${link}\n${p.text}`;
  }
  return { text: text.slice(0, 9000), facts: first.facts, pages, forms, viewport: first.viewport };
}

// What the code can state for certain about the pages it read. Each is something the owner can check in a minute.
const PROOF = /case stud|testimonial|trusted by|our (clients|customers)|clients include|customers include|projects? (completed|delivered)|\b\d[\d,]*\+? (years|projects|clients|customers|installations)\b|since (19|20)\d\d|established (in )?(19|20)\d\d|\breviews?\b/i;
function measured(read: SiteRead): AuditIssue[] {
  const out: AuditIssue[] = [];
  if (!read.viewport) out.push({ kind: 'fact', theme: 'phones', problem: 'the layout is not set up for phones', evidence: 'no mobile layout setting on the home page', observation: 'On a phone your home page loads as the desktop layout shrunk down, which makes it hard to read and tap.', fix: 'rebuild the home page so it fits a phone screen with readable text and tappable buttons', impact: 85 });
  if (!PROOF.test(read.text)) out.push({ kind: 'fact', theme: 'proof', problem: 'no customer names, numbers or case studies on the pages read', evidence: 'none of the pages read names a customer or gives a number', observation: `I read your home page${read.pages.length > 1 ? ' and the main pages behind it' : ''} and could not find a customer name, a number or a case study that shows who you have worked for.`, fix: 'add a short strip of customer names and one concrete result near the top of the home page', impact: 72 });
  if (read.forms === 0) out.push({ kind: 'fact', theme: 'form', problem: 'no enquiry form on any page read', evidence: 'no form on the pages read', observation: 'The pages I read have no enquiry form, only a contact link or an email address.', fix: 'add a short enquiry form with two or three fields that reports to your analytics', impact: 62 });
  return out;
}

// A quote that is close to a real line (a word dropped, an ellipsis, a changed quote mark) is replaced by that real line, so what the owner sees is always exact.
const words = (s: string) => norm(s).replace(/[^a-z0-9' ]+/g, ' ').split(' ').filter(w => w.length > 1);
function snapToPage(evidence: string, text: string): string | null {
  if (norm(text).includes(norm(evidence))) return evidence;
  const ew = new Set(words(evidence));
  if (ew.size < 4) return null;
  let best: { line: string; score: number } | null = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('PAGE ') || line.length < 25) continue;
    const lw = new Set(words(line));
    let hit = 0; for (const w of ew) if (lw.has(w)) hit++;
    const score = hit / Math.max(ew.size, lw.size);
    if (!best || score > best.score) best = { line, score };
  }
  return best && best.score >= 0.7 ? best.line.slice(0, 220) : null;
}

const PROMPT = `You are reading a B2B company's website on behalf of Samuel Adefila, a web designer and developer (Framer and Next.js, a CMS the team can edit, analytics on forms, redirects that protect search traffic) who rebuilds company websites for founders and business owners.

Below is what the site says. Work out:
1. what the company sells and to whom;
2. up to 2 problems on THIS site that cost them enquiries, each pointing at a line the site really says;
3. how Samuel could contribute, in one specific sentence about them;
4. the founder, CEO, managing director or owner, but ONLY if the text clearly ties a name to that role ("founded by", "CEO", "Managing Director"); otherwise null.

Rules, all strict:
- "evidence" must be ONE exact sentence or headline copied word for word from SITE TEXT, at least 25 characters. The MEASURED FACTS are context only: never quote them, never use them as evidence.
- Good problems are about what the words say: a headline that never says what they sell or who for, a claim with nothing behind it ("trusted partner" with no name), a service page that never says the next step, a page that talks about the company and not the customer's problem. NOT about a missing button or "contact us" link.
- Be specific to this company. No "improve your brand", no "looks dated".
- "fix" is one concrete change to that line or page, in a sentence.
- "impact" is 0-100: how much it likely costs them. Be strict, most are under 70.
- If you find nothing that solid, return an empty issues list.

Return ONLY JSON: {"sells":"","audience":"","issues":[{"problem":"","evidence":"","fix":"","impact":0}],"contribute":"","person":{"name":"","role":""} or null}`;

export async function auditSite(name: string, website: string): Promise<SiteAudit | null> {
  const read = await readSite(website);
  if (!read || read.text.length < 300) return null;
  const raw = await ask(`${PROMPT}\n\nCompany: ${name}\nWebsite: ${website}\n\nMEASURED FACTS (context only)\n${read.facts.join('\n')}\n\nSITE TEXT\n${read.text}`, { maxTokens: 1500, json: true });
  let parsed: { sells?: string; audience?: string; issues?: { problem?: string; evidence?: string; fix?: string; impact?: number }[]; contribute?: string; person?: { name?: string; role?: string } | null };
  try { parsed = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? ''); } catch { return null; }
  const haystack = norm(read.text);
  const quoted: AuditIssue[] = (parsed.issues ?? [])
    .filter(i => i?.problem && i.evidence && i.fix)
    .map(i => ({ kind: 'quote' as const, theme: 'message', problem: String(i.problem).trim(), evidence: String(i.evidence).trim().replace(/^["'“]|["'”]$/g, ''), observation: '', fix: String(i.fix).trim(), impact: Math.max(0, Math.min(80, Number(i.impact) || 0)) }))
    .filter(i => i.evidence.length >= 25)
    // The sentence has to be on the site, in the page text (not in a measured-facts line): exact, or snapped to the real line it came from.
    .map(i => ({ ...i, evidence: snapToPage(i.evidence, read.text) ?? '' }))
    .filter(i => i.evidence.length >= 25);
  // A quoted finding is more personal than a measured one, so it is preferred when it is about as strong.
  const issues = [...quoted, ...measured(read)].sort((a, b) => (b.impact + (b.kind === 'quote' ? 8 : 0)) - (a.impact + (a.kind === 'quote' ? 8 : 0)));
  const best = issues[0] ?? null;
  const pn = String(parsed.person?.name ?? '').trim();
  const person = pn && pn.length < 60 && haystack.includes(norm(pn)) ? { name: pn, role: String(parsed.person?.role ?? '').trim() } : null;
  // Measured findings are certain; a quoted one is as strong as the model judged it, never above 80.
  const confidence = !best ? 0 : best.kind === 'fact' ? Math.min(85, best.impact + 10) : best.impact;
  return { person, sells: String(parsed.sells ?? '').trim(), audience: String(parsed.audience ?? '').trim(), issues, best, confidence, contribute: String(parsed.contribute ?? '').trim(), pages: read.pages, rawIssues: (parsed.issues ?? []).length };
}
