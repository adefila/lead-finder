import { ask } from '@/lib/ai';
import { PROOF, SAMUEL, VOICE, hasGenericClose } from '@/lib/claude';
import { humanize } from '@/lib/compose';
import { dedupeGreeting, ensureGreeting, fixCurrency, fixGreeting, softenAbsolutes, softenOptOut } from '@/lib/greeting';
import type { SiteAudit } from '@/lib/siteaudit';

// Writes the one email for a B2B lead from what was verified on its site: one plain observation, the one change, one easy question.
const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

const EXAMPLE = `Subject: A clearer home page headline

Hi Mark,

Your home page headline reads "Innovative solutions for modern industry", and it doesn't say you fabricate steel or who you build for.

I'd rewrite it to something like "Custom steel fabrication for factories and builders", so a buyer knows within a few seconds they are in the right place.

Would a one-page sketch of that first screen for your site be useful? Just say so if not.

Samuel
adefilasamuel.com`;

export async function draftFromAudit(company: string, audit: SiteAudit, retried = false, news?: string): Promise<string | null> {
  const best = audit.best;
  if (!best) return null;
  const greeting = audit.person ? `Hi ${audit.person.name.split(/\s+/)[0]},` : `Hi ${company} team,`;
  const found = best.kind === 'quote'
    ? `What he noticed: their home page or key pages say "${best.evidence}". Why it costs them: ${best.problem}.`
    : `What he noticed (checked on their site): ${best.observation}`;
  const prompt = `Write one cold email from Samuel Adefila to the owner of a B2B company, built on one thing he found on their website.

About Samuel: ${SAMUEL}

${PROOF}

${found}
The change he would make: ${best.fix}
They sell: ${audit.sells || 'unknown'}, to: ${audit.audience || 'unknown'}.${news ? `
Public news about them: "${news}". You may mention it once, briefly and factually, only to explain why you are writing now (for example "saw the news about your round"). No congratulations, no praise.` : ''}

Format, and follow this example closely in structure and tone:
${EXAMPLE}

Rules:
- Line 1 is "Subject: ..." (under 7 words, names the page or the change, no clickbait, and NOT the subject of the example), then a blank line.
- The greeting is exactly: ${greeting}
- Three short paragraphs, under 85 words in total: (1) what he noticed${best.kind === 'quote' ? ', quoting the words above exactly once in quotation marks' : ', stated plainly in your own words'}; (2) the one change, giving the replacement line in quotation marks exactly as it appears in the change above (do not invent another), and what it lets a visitor do; (3) a one-sentence offer of a one-page sketch of that change for their site, then "Just say so if not."
- Do not use any proof point unless it truly fits; usually leave it out.
- Sign off "Samuel" and on the next line "adefilasamuel.com".
- Say nothing that is not in the facts above. No mention of tools, "measured", analysis, Google, reviews or ratings.

${VOICE}

Return ONLY the email text.`;
  const raw = (await ask(prompt, { maxTokens: 600 })).trim().replace(/^```\w*\n?|```$/g, '').trim();
  if (!/^Subject:\s*\S/i.test(raw)) return retried ? null : draftFromAudit(company, audit, true, news);
  const text = dedupeGreeting(ensureGreeting(fixCurrency(softenOptOut(dedupeGreeting(fixGreeting(softenAbsolutes(humanize(raw)))))), 'en'));
  // Same ending every time, with a blank line before the name.
  const body = text.replace(/\s*Samuel\s*\n?\s*adefilasamuel\.com\s*$/i, '').trimEnd() + '\n\nSamuel\nadefilasamuel.com';
  const ev = norm(best.evidence);
  const quoted = best.kind === 'fact' || norm(text).includes(ev.slice(0, Math.min(30, ev.length)));
  const leaked = /measured facts|buttons and links that ask|meta description|page title|h1:/i.test(text);
  if (/^Subject:\s*A clearer home page headline\s*$/im.test(text) || !quoted || leaked || hasGenericClose(text) || /\b(undefined|NaN)\b/.test(text)) return retried ? null : draftFromAudit(company, audit, true, news);
  return body;
}
