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
    // A space at every line break and element end, so a headline split over spans or a <br> reads "for Visual", not "forVisual".
    const spaced = ($(e).html() ?? '').replace(/<br\s*\/?>|<\/(span|div|p|li|strong|em|b|i|a|mark|small|h[1-6])>/gi, m => m + ' ');
    const t = cheerio.load(`<x>${spaced}</x>`).text().replace(/\s+/g, ' ').trim();
    if (t.length > 12 && t.length < 400 && !NOISE.test(t)) parts.push(t);
  });
  const text = [...new Set(parts)].join('\n');
  let host = ''; try { host = new URL(url).hostname; } catch { /* ignore */ }
  const links = [...new Set($('a[href]').toArray().map(e => { try { return new URL($(e).attr('href')!, url).toString().split('#')[0]; } catch { return ''; } })
    .filter(u => { try { return new URL(u).hostname === host && KEY_PAGE.test(new URL(u).pathname + '/'); } catch { return false; } }))];
  return { text, facts, links, forms, viewport };
}

export interface SiteRead { text: string; facts: string[]; pages: string[]; forms: number; viewport: boolean }

// Sites built in JavaScript (most startup sites) send almost no text in their raw HTML. Their rendered text comes from the free r.jina.ai reader.
async function renderedText(url: string): Promise<string | null> {
  try {
    const res = await fetch('https://r.jina.ai/' + url, { headers: { Accept: 'text/plain', 'X-Return-Format': 'markdown' }, signal: AbortSignal.timeout(25000) });
    if (!res.ok) return null;
    const md = await res.text();
    const lines = md.split('\n').map(l => l.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^[#>*\-\s]+/, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim())
      .filter(l => l.length > 12 && l.length < 400 && !NOISE.test(l) && !/^(title|url source|markdown content|published time):/i.test(l));
    return [...new Set(lines)].join('\n');
  } catch { return null; }
}

export async function readSite(website: string): Promise<SiteRead | null> {
  const home = await getHtml(website);
  const first = home ? readPage(home, website) : null;
  if (!first || first.text.length < 300) {
    const rendered = await renderedText(website);
    // forms -1 and viewport true: with only the rendered text, those two cannot be measured, so no finding is made about them.
    if (rendered && rendered.length >= 300) return { text: `PAGE ${website}\n${rendered}`.slice(0, 9000), facts: first?.facts ?? [], pages: [website], forms: -1, viewport: true };
    return null;
  }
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
  // "No customer names" is not measured any more: it is the same generic line for every company, so it is not an email worth sending.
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
- The problem is always about the WORDS of a headline or opening line. Never about a missing button, form, link, "Get started", trial, demo or sign-up: you cannot see those, so you cannot know they are missing.
- "fix" is one concrete change to that line, in a sentence, and it must include a ready replacement line in double quotes, written only from facts the site itself states (never invent a customer, number or feature).
- "impact" is 0-100: how much it likely costs them. Be strict, most are under 70.
- If you find nothing that solid, return an empty issues list.

Return ONLY JSON: {"sells":"","audience":"","issues":[{"problem":"","evidence":"","fix":"","impact":0}],"contribute":"","person":{"name":"","role":""} or null}`;

// Why the last audit returned null, so the dry run can say it.
export let lastFail = '';

export async function auditSite(name: string, website: string): Promise<SiteAudit | null> {
  const read = await readSite(website);
  if (!read || read.text.length < 300) { lastFail = 'page text too short or unreachable'; return null; }
  // Only AI companies: the site has to talk about AI in more than a passing mention.
  const aiHits = (read.text.match(/\b(ai|llms?|agentic|agents?|assistants?|neural|robots?|machine learning|generative|gpt|copilot|foundation models?|mcp)\b/gi) ?? []).length;
  if (aiHits < 2) { lastFail = `not an AI company (${aiHits} mentions of AI on the site)`; return null; }
  const prompt = `${PROMPT}\n\nCompany: ${name}\nWebsite: ${website}\n\nMEASURED FACTS (context only)\n${read.facts.join('\n')}\n\nSITE TEXT\n${read.text}`;
  type Parsed = { sells?: string; audience?: string; issues?: { problem?: string; evidence?: string; fix?: string; impact?: number }[]; contribute?: string; person?: { name?: string; role?: string } | null };
  // One retry when the answer is not valid JSON (a cut-off or a stray quote).
  let parsed: Parsed | null = null;
  for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
    const raw = await ask(prompt, { maxTokens: 1500, json: true });
    try { parsed = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? '') as Parsed; } catch { lastFail = 'model answer was not JSON: ' + String(raw).slice(0, 80).replace(/\s+/g, ' '); }
  }
  if (!parsed) return null;
  const haystack = norm(read.text);
  const quoted: AuditIssue[] = (parsed.issues ?? [])
    .filter(i => i?.problem && i.evidence && i.fix)
    .map(i => ({ kind: 'quote' as const, theme: 'message', problem: String(i.problem).trim(), evidence: String(i.evidence).trim().replace(/^["'“]|["'”]$/g, ''), observation: '', fix: String(i.fix).trim(), impact: Math.max(0, Math.min(80, Number(i.impact) || 0)) }))
    .filter(i => i.evidence.length >= 25)
    // Not about a button, form or link (the reader cannot see those), and not an animated word list that repeats a word ("GTM GTM design ...").
    .filter(i => !/\b(button|cta|call[- ]to[- ]action|get started|sign[- ]?up|trial|demo|book a|contact (us|page)|form|link)\b/i.test(`${i.problem} ${i.fix}`) && !/\b(\w{2,})\s+\1\b/i.test(i.evidence) && !/\b\w\s\w\s\w\s\w\b/.test(i.evidence) && !/(.{20,}?)\s*\1/i.test(i.evidence))
    // The sentence has to be on the site, in the page text (not in a measured-facts line): exact, or snapped to the real line it came from.
    .map(i => ({ ...i, evidence: snapToPage(i.evidence, read.text) ?? '' }))
    .filter(i => i.evidence.length >= 25);
  // A quoted finding is more personal than a measured one, so it is preferred when it is about as strong.
  // A quoted headline finding that is solid enough (55 or more) always comes before a measured one: it is about their own words, the measured ones are generic.
  const rank = (i: AuditIssue) => (i.kind === 'quote' && i.impact >= 55 ? 1000 : 0) + i.impact;
  const issues = [...quoted, ...measured(read)].sort((a, b) => rank(b) - rank(a));
  const best = issues[0] ?? null;
  const pn = String(parsed.person?.name ?? '').trim();
  const person = pn && pn.length < 60 && haystack.includes(norm(pn)) ? { name: pn, role: String(parsed.person?.role ?? '').trim() } : null;
  // Measured findings are certain; a quoted one is as strong as the model judged it, never above 80.
  const confidence = !best ? 0 : best.kind === 'fact' ? Math.min(85, best.impact + 10) : best.impact;
  return { person, sells: String(parsed.sells ?? '').trim(), audience: String(parsed.audience ?? '').trim(), issues, best, confidence, contribute: String(parsed.contribute ?? '').trim(), pages: read.pages, rawIssues: (parsed.issues ?? []).length };
}
