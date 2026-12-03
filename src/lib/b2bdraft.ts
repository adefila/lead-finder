import { ask } from '@/lib/ai';
import { PROOF, SAMUEL, VOICE, hasGenericClose } from '@/lib/claude';
import { humanize } from '@/lib/compose';
import { dedupeGreeting, ensureGreeting, fixCurrency, fixGreeting, softenAbsolutes, softenOptOut } from '@/lib/greeting';
import type { SiteAudit } from '@/lib/siteaudit';

// Writes the one email for a B2B lead from what was verified on its site: their own words, the one change, one easy question.
const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

export async function draftFromAudit(company: string, audit: SiteAudit, retried = false): Promise<string | null> {
  const best = audit.best;
  if (!best) return null;
  const greeting = audit.person ? `Hi ${audit.person.name.split(/\s+/)[0]},` : `Hi ${company} team,`;
  const prompt = `Write one cold email from Samuel Adefila to the owner of a B2B company, built on what he found on their website.

About Samuel: ${SAMUEL}

${PROOF}

What he found, checked against their site:
- Company: ${company}. They sell: ${audit.sells || 'unknown'}. To: ${audit.audience || 'unknown'}.
- Their own words on the site: "${best.evidence}"
- Why it costs them: ${best.problem}
- The change he would make: ${best.fix}
- How he can contribute: ${audit.contribute || best.fix}

Format:
- Line 1 is "Subject: ..." (under 7 words, names the page or the change, no clickbait), then a blank line.
- The greeting is exactly: ${greeting}
- Body under 90 words, three short paragraphs:
  1. What he noticed. Quote their own words above once, exactly, in quotation marks, as a plain neutral fact.
  2. The one change he would make and what it lets a visitor do. At most one proof point, only if it truly fits.
  3. One question answerable in one word that names the change (offer a one-page sketch of it for their site), then a short way out ("just say so if not").
- Sign off "Samuel" and on the next line "adefilasamuel.com".
- Say nothing that is not in the facts above. No HTTPS, SEO, viewport, load time, optimisation or automation words. No mention of Google, reviews or ratings.

${VOICE}

Return ONLY the email text.`;
  const raw = (await ask(prompt, { maxTokens: 700 })).trim().replace(/^```\w*\n?|```$/g, '').trim();
  if (!/^Subject:\s*\S/i.test(raw)) return retried ? null : draftFromAudit(company, audit, true);
  const text = dedupeGreeting(ensureGreeting(fixCurrency(softenOptOut(dedupeGreeting(fixGreeting(softenAbsolutes(humanize(raw)))))), 'en'));
  // The quote must really be in the email, and the close must name something specific.
  const quoted = norm(text).includes(norm(best.evidence).slice(0, Math.min(40, norm(best.evidence).length)));
  if (!quoted || hasGenericClose(text) || /\b(undefined|NaN)\b/.test(text)) return retried ? null : draftFromAudit(company, audit, true);
  return text;
}
