import { ask } from '@/lib/ai';
import type { Lead } from '@/types/lead';
import { humanize } from '@/lib/compose';
import { dedupeGreeting, ensureGreeting, fixCurrency, fixGreeting, softenAbsolutes, softenOptOut } from '@/lib/greeting';
import { templateDraft, templateFollowUp } from '@/lib/templatedraft';
import { systemsFor, hasCheck, isJobLead, isB2B, leadLanguage, leadStory, LANGUAGE_NAME } from '@/lib/leadview';

// The model name is kept for the call sites; which model really answers is decided in ai.ts (Gemini when its key is set, else Claude).
const MODEL = 'claude-haiku-4-5-20251001';

export const SAMUEL = `
Samuel Adefila is a Top-Rated web developer and designer (Upwork, 100% Job Success Score, 50+ sites delivered), based in Nigeria and working with teams worldwide.
His focus now is B2B: he redesigns and rebuilds company websites for founders and business owners, in Framer or custom code (Next.js), with a CMS the team can edit, forms that report to their analytics, redirects that protect their search traffic, and a clean handover.
Typical timelines: a landing page in 5 to 7 days, a full multi-page B2B site in about 4 weeks. Fixed scope and price. Portfolio: adefilasamuel.com.
He also does Figma design, Webflow migrations to Framer, UI/UX and product engineering, and monthly retainers for ongoing website work.
For local businesses he can also set up simple systems (online booking with reminders, quote forms, review requests), but local businesses are no longer his focus.
Good lead signals: a B2B company whose website undersells what it sells or looks dated or generic; a founder or owner; launching a product or entering a new market; needs a designer or front-end developer for the web.
`.trim();

// Every call in this file goes through ai.ts. This keeps the shape of the old client, so the code below did not have to change.
function getClient() {
  return {
    messages: {
      create: async (p: { model?: string; max_tokens: number; messages: { role: string; content: string }[] }) => ({
        content: [{ type: 'text' as const, text: await ask(p.messages.map(m => m.content).join(' '), { maxTokens: p.max_tokens }) }],
      }),
    },
  };
}

// ─── Job lead scoring ────────────────────────────────────────────────────────

// Leads below their bar are not saved, and saved ones still in To contact move to Skipped.
// Jobs need a clear niche match. Local businesses are pitched simple systems most of them can
// use, so a plausible fit is worth an email: at 65 most of them were being skipped.
export const MIN_FIT = Number(process.env.MIN_FIT_SCORE ?? 65);
export const MIN_FIT_BUSINESS = Number(process.env.MIN_FIT_BUSINESS_SCORE ?? 50);
export const minFitFor = (l: Pick<Lead, 'source'>) => isJobLead(l) ? MIN_FIT : MIN_FIT_BUSINESS;
const SCORE_BATCH = 40;

// Scores every lead 0-100. Done in batches so a long list never cuts the answer short. A lead
// whose batch fails comes back without a score: it is not saved this time and is tried again
// on the next search.
export async function scoreJobs(jobs: Lead[]): Promise<Lead[]> {
  if (!jobs.length) return [];
  console.log(`[claude] Scoring ${jobs.length} leads in batches of ${SCORE_BATCH}...`);
  const batches: Lead[][] = [];
  for (let i = 0; i < jobs.length; i += SCORE_BATCH) batches.push(jobs.slice(i, i + SCORE_BATCH));
  const scores = new Map<string, number>();
  let failedBatches = 0;
  for (let i = 0; i < batches.length; i += 3) {
    const results = await Promise.all(batches.slice(i, i + 3).map(b => scoreBatch(b).catch(e => {
      failedBatches++;
      console.error('[claude] scoring batch failed:', (e as Error).message);
      return new Map<string, number>();
    })));
    results.forEach(m => m.forEach((v, k) => scores.set(k, v)));
  }
  // The model could not be reached: a lead the app can write a true template email for is kept at just above the bar, so searches
  // keep bringing in leads. Roles and leads with nothing to say are left unscored and tried again next search.
  if (failedBatches) {
    let kept = 0;
    for (const j of jobs) if (!scores.has(j.id) && templateDraft(j)) { scores.set(j.id, minFitFor(j) + 5); kept++; }
    if (kept) console.warn(`[claude] ${kept} leads kept with a plain score because the model could not be reached`);
  }
  const unscored = jobs.filter(j => !scores.has(j.id)).length;
  if (unscored) console.warn(`[claude] ${unscored} leads got no score; they will be tried again next search`);
  return jobs
    .map(j => ({ ...j, score: scores.get(j.id) }))
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
}

async function scoreBatch(jobs: Lead[]): Promise<Map<string, number>> {
  const input = jobs.map(j => ({
    id: j.id,
    source: j.source,
    title: j.title,
    context: j.company,
    description: j.description.slice(0, 500),
    ...(isB2B(j) ? { segment: 'b2b' } : {}),
    hasEmail: !!j.contactEmail,
    hasPhone: !!j.contactPhone,
    ...(isJobLead(j) ? {} : { siteText: (j.siteText ?? '').slice(0, 300) }),
  }));

  const msg = await getClient().messages.create({
    model: MODEL,
    max_tokens: 4096,
    messages: [{
      role: 'user',
      content: `You are ranking leads for this freelancer:
${SAMUEL}

Score each lead 0-100 for how good a fit it is for Samuel: how likely it is to turn into paid work he is well suited to and would win.

Be honest and use the whole range. Roles (sources "job" and "remote") are kept at ${MIN_FIT} or more; local businesses (every other source) at ${MIN_FIT_BUSINESS} or more.
- 80-100: a strong fit. You could name the specific reason in one sentence (the exact niche skill the role asks for, or the clear website or system problem this business has and can afford to fix).
- 50-79: a plausible fit: a real, active business he could help, or a role close to his niche.
- Below 50: a poor fit, a long shot, or not really his kind of work.

For source "remote" (a remote job or contract from a job board, open to someone based in Nigeria): hands-on Framer, Webflow, landing page, marketing website, product design, UI/UX or product engineering roles score high (70-90). Generic senior software engineering or roles needing deep backend skills score lower. A listing that names the UK, Germany or Australia adds points.

For source "job" (a full-time role in Samuel's niche; the description starts "Open to: ..." for a remote role open to someone in Nigeria, or "Relocation: <country>" for an on-site role abroad that offers visa sponsorship or relocation): hands-on Framer, Webflow, landing page, marketing website, product design, UI/UX or product engineering roles score high (70-90). Relocation roles in the UK, Ireland, Canada, Australia, the Netherlands or Luxembourg add points. Generic senior software engineering or roles needing deep backend skills score lower. A listing that asks for existing work authorisation scores low (10-30).

For source "places" (a local business found on Google with no website or a weak one):
- Established business (many Google reviews, good rating) with no website or a clearly outdated/broken one scores high.
- Higher-ticket industries (dental, legal, med spa, real estate, architecture, contractors) score higher than low-margin ones.
- hasEmail adds points (easy to reach). No email but a phone number is still workable.
- A business that takes bookings, quotes or enquiries only by phone or email (clinics, salons, trades, studios) is a good fit for his booking, quote and review systems even when its website looks fine. siteText, when present, shows how they take bookings.
- Minor website issues only, with nothing else to offer them, score lower.

For any lead with segment "b2b" (a B2B company with its own website, found on Google Maps or newly registered on Companies House; this overrides the "places" and "companies_house" rules above): Samuel's best clients are founders and owners of companies that sell to other businesses and need a clearer, faster, more credible website: software and SaaS, IT and digital services, consultancies, agencies, fintech, logistics, engineering, training and other professional services.
- 70-100: a real B2B company with a team, a website that undersells what it does or looks dated or generic, and a way to reach the founder or owner (hasEmail, or a named director).
- 50-69: a plausible B2B company where the site text is thin or the offer is unclear.
- Below 50: not really B2B (a shop or consumer service), a holding or shell company, a one-person side project, or a company that already has a clearly excellent, modern website.
- hasEmail adds points. Reviews and ratings do not matter for B2B.

For source "osm" (a local business from OpenStreetMap whose website is online but weak): score like "places"; they have no review data, so judge on trade value and how clear the website problems are.

For source "companies_house" (a UK company registered in the last few weeks): a brand-new customer-facing business with no website is a strong lead (70-90). Higher-ticket trades (dental, legal, estate agency, architects, clinics) score higher. hasEmail adds points; a named director is workable via LinkedIn. Deduct if the "company" looks like a holding or shell company.

Return ONLY a JSON array, no commentary: [{"id": "...", "score": 0-100}]

Leads:
${JSON.stringify(input)}`,
    }],
  });

  const c = msg.content[0];
  const match = c?.type === 'text' ? c.text.match(/\[[\s\S]*\]/) : null;
  if (!match) throw new Error('no JSON in the answer');
  const scored = JSON.parse(match[0]) as { id: string; score: number }[];
  return new Map(scored.filter(s => typeof s.score === 'number').map(s => [s.id, Math.max(0, Math.min(100, Math.round(s.score)))]));
}

// ─── Outreach drafts ─────────────────────────────────────────────────────────

type DraftKind = 'job' | 'places' | 'b2b' | 'newco' | 'remote' | 'inbound' | 'visitor';

function draftKind(l: Lead): DraftKind {
  if (l.source === 'places' && isB2B(l)) return 'b2b';
  if (l.source === 'places' || l.source === 'osm') return 'places';
  if (l.source === 'companies_house') return 'newco';
  if (l.source === 'remote') return 'remote';
  if (l.source === 'website') return 'inbound';
  if (l.source === 'visitor') return 'visitor';
  return 'job';
}

// Each local-business message uses a different fact as the one-line "why I'm writing to you".
const PLACES_ANGLES = [
  'SITE DETAIL: something specific from their site text (a service they offer, how they take bookings or enquiries, how long they have been running).',
  'CUSTOMER VIEW: what a customer can or can\'t do when they find them on a phone today (book, ask for a quote, see prices).',
  'LOCAL: their town or neighbourhood and the people there looking for their kind of business.',
  'THEIR GOAL: what a business like theirs wants more of (bookings, calls, enquiries, walk-ins), tied to one thing you noticed.',
  'REPUTATION: how customers talk about them (review count or rating). Only use this if the findings mention reviews.',
];

// How the first line grabs them. Rotated separately from the angle, so pairs never repeat.
// None of them opens with "I'm a web developer": the reader cares about their business first.
const HOOKS = [
  'NOTICED (REVIEWS OR RESULTS): open with one specific, true good thing from the findings or site text: a rating and review count, years in business, a service they are clearly known for. One plain sentence, stated as a fact, only what the text supports. If the findings hold no reviews or rating, use a detail from the site text instead. E.g. "Bright Smile has a 4.9 rating across 120 Google reviews."',
  'PROOF: open with the proof point most relevant to them, then connect it to them in the next sentence. E.g. "The last booking app I designed paid out over $10K to its users in its first month. I\'d like to set up something simpler for Bright Smile." Do not repeat a proof point later in the message.',
  'NOTICED (WHAT THEY DO): open with one specific thing from their site text about how they work or who they serve, as a fact that shows you read it. One plain sentence, no praise words, nothing the text does not say. E.g. "Bright Smile runs evening check-ups for people who work days."',
  'OFFER: open with the offer itself in one plain line. E.g. "I\'d like to set up online booking for Bright Smile, at a fixed price and live in two weeks."',
];

// B2B: the fact used for "why them", and how the first line grabs a founder or owner.
const B2B_ANGLES = [
  'SITE DETAIL: something specific from their site text (what they sell, who it is for, a product or service name).',
  'BUYER VIEW: what a prospective customer sees first on their homepage and can or cannot do there (find pricing, book a demo, understand the product).',
  'POSITIONING: how clearly the page says what they do and who it is for, stated neutrally.',
  'GROWTH: where the company seems to be heading (a new product, hiring, a new market), tied to one thing on the site.',
];
const B2B_HOOKS = [
  'NOTICED (WHAT THEY SELL): open with one specific, true fact from the site text: a real product or service name and who it is for. One plain sentence, no praise words, nothing the text does not say. E.g. "Northwind sells route planning software to regional freight carriers."',
  'NOTICED (THEIR WORDS): open by quoting a short phrase exactly as it appears on their homepage, stated neutrally and without comment on whether it works. E.g. "Northwind\'s homepage opens with "Logistics, rethought"." Only quote words that are in the site text.',
  'FIX: open with the one thing you would fix, in one plain line, tied to a real page or product in the site text. E.g. "Northwind\'s pricing page has no way to book a demo, and I\'d add one." Only if the site text supports it.',
  'NOTICED (WHO IT IS FOR): open with one specific fact from the site text about the customers they serve or the problem they solve. One plain sentence, stated as fact. E.g. "Northwind\'s customers are freight carriers that plan routes by hand today."',
];

function angleFor(l: Lead, slot: number): string {
  const hasReviews = /review/i.test(l.description);
  const pool = hasReviews ? PLACES_ANGLES : PLACES_ANGLES.slice(0, -1);
  return pool[slot % pool.length];
}

function describe(l: Lead, i: number, kind: DraftKind, angleBase = 0, hookBase = 0): string {
  if (kind === 'places') {
    const channel = l.contactEmail ? 'EMAIL' : 'DM';
    return [
      `BUSINESS ${i + 1} (ID: ${l.id}):`,
      `Channel: ${channel}`,
      `Language: ${LANGUAGE_NAME[leadLanguage(l)]}`,
      `Hook: ${HOOKS[(hookBase + i) % HOOKS.length]}`,
      `Angle: ${angleFor(l, angleBase + i)}`,
      `Business name: ${l.title}`,
      `Type and city: ${l.company}`,
      `Website: ${l.contactLinks?.website ?? 'none'}`,
      `Idea to offer: ${systemsFor(l)[0] ?? 'none'}`,
      `Findings: ${l.description.slice(0, 500)}`,
      `Site text: ${(l.siteText ?? 'none').slice(0, 1800)}`,
    ].join('\n');
  }
  if (kind === 'b2b') {
    return [
      `COMPANY ${i + 1} (ID: ${l.id}):`,
      `Channel: EMAIL`,
      `Language: ${LANGUAGE_NAME[leadLanguage(l)]}`,
      `Hook: ${B2B_HOOKS[(hookBase + i) % B2B_HOOKS.length]}`,
      `Angle: ${B2B_ANGLES[(angleBase + i) % B2B_ANGLES.length]}`,
      `Company: ${l.title}`,
      `Type and city: ${l.company}`,
      `Website: ${l.contactLinks?.website ?? 'none'}`,
      `Problem found: ${leadStory(l).ownerProblems[0] ?? 'none recorded: find a plain, visible one in the site text'}`,
      `Fix to offer: ${leadStory(l).fixes[0] ?? 'none recorded: name one concrete fix for the problem you state'}`,
      `Findings: ${l.description.slice(0, 400)}`,
      `Site text: ${(l.siteText ?? 'none').slice(0, 1800)}`,
    ].join('\n');
  }
  if (kind === 'newco') {
    return [
      `COMPANY ${i + 1} (ID: ${l.id}):`,
      `Channel: ${l.contactEmail ? 'EMAIL' : 'LINKEDIN'}`,
      `Company: ${l.title}`,
      `Trade and town: ${l.company}`,
      `Director: ${l.contactName ?? 'unknown'}`,
      `Idea to offer: ${systemsFor(l)[0] ?? 'none'}`,
      `Findings: ${l.description.slice(0, 400)}`,
      `Site text: ${(l.siteText ?? 'none').slice(0, 1200)}`,
    ].join('\n');
  }
  if (kind === 'remote') {
    return `ROLE ${i + 1} (ID: ${l.id}):\nRole: ${l.title}\nCompany and terms: ${l.company}\nListing: ${l.description.slice(0, 900)}`;
  }
  if (kind === 'inbound') {
    return [
      `ENQUIRY ${i + 1} (ID: ${l.id}):`,
      `From: ${l.contactName ?? 'unknown'} <${l.contactEmail}>`,
      `Company or name: ${l.title}`,
      `Details: ${l.company}`,
      `Their website: ${l.contactLinks?.website ?? 'none given'}`,
      `What they wrote: ${l.description.slice(0, 1500)}`,
    ].join('\n');
  }
  if (kind === 'visitor') {
    return [
      `COMPANY ${i + 1} (ID: ${l.id}):`,
      `Company: ${l.title}`,
      `Website: ${l.contactLinks?.website ?? 'none'}`,
      `Site text: ${(l.siteText ?? 'none').slice(0, 1500)}`,
    ].join('\n');
  }
  return [
    `ROLE ${i + 1} (ID: ${l.id}):`,
    `Channel: ${l.contactEmail ? `EMAIL to ${l.contactEmail}` : 'APPLICATION'}`,
    `Role: ${l.title}`,
    `Company, country and terms: ${l.company}`,
    `Listing: ${l.description.slice(0, 900)}`,
    l.contactEmail ? `Company site text: ${(l.siteText ?? 'none').slice(0, 1500)}` : '',
  ].filter(Boolean).join('\n');
}

export const VOICE = `Voice (strict, applies to every message):
- Warm, clear and professional: an experienced freelancer writing to a business owner he respects. It should read like one person wrote it by hand for this one reader.
- Plain English and full sentences. Contractions are fine. No slang, no hype, no jokes, no over-familiarity.
- Short paragraphs of one to three sentences, with a blank line between them.
- Never use em dashes or en dashes (— or –) anywhere, including the subject. Use a comma, a full stop or "and" instead.
- No semicolons, no exclamation marks, no bullet points, no bold, no emojis, no ALL CAPS.
- Never use: elevate, leverage, seamless, streamline, boost, unlock, transform, stunning, top-notch, cutting-edge, game-changer, delighted, reach out, touch base, circle back, synergy, I hope this finds you well, I came across, I wanted to, quick question.
- Be specific and honest. Never exaggerate or promise results you can't know.
- Never say or imply that their website, brand or business looks old, dated, tired, unchanged, plain, weak or in need of a rebuild or fix, in the subject or the body ("looks like it hasn't changed in years", "needs a rebuild", "outdated"). State only neutral facts and what Samuel would set up.
- Keep every amount exactly as written in the facts, with its currency. BookedEZ paid out over $10K in US dollars: in any language write dollars or $10,000, never euros or another currency.
- No flattery formulas ("says a lot about", "clearly passionate", "impressive work"). If you compliment, make it concrete and brief, and skip it entirely when there's nothing real to say.
- Vary how each message opens. No two messages in this batch may start their second sentence the same way.`;

// How every cold message is built: a short, confident introduction of Samuel with one
// offer and one proof point. The long "observation, why it matters, free advice" shape read
// like every other cold email and every blog template, so it is gone.
export const PROOF = `Proof points (true, use at most ONE per message and vary which):
- Top Rated on Upwork, 100% Job Success, 50+ projects delivered.
- He redesigned and rebuilt 12 pages of DLP Africa's website, a telecommunications company in Ghana, in four weeks, with a CMS for seven products, tracked forms and a clean handover.
- He built the landing page for The Initial, a consultancy, and its founder got 5+ new clients from it.
- He audited and fixed Leadopo's multi-language Framer website, a lead generation SaaS, at the source.
- He designed BookedEZ, a booking app that paid out over $10K to artists and event organisers in its first month.`;

const APPROACH = `Approach (a pitch, short and direct, applies to every cold message):
- This is Samuel introducing himself and making one clear offer. It is not an essay about their business and not free advice.
- Body under 80 words (DMs under 50). Three or four very short paragraphs.
- Build it in this order:
  1. The hook: the first line after the greeting, written in the style on the "Hook" line (NOTICED when there is no Hook line). Everything in the hook must be true and come from the findings or site text: never invent what their customers do, want or say, and never write "a lot of businesses tell me" or any statistic. Never open with who Samuel is ("I'm a web developer", "My name is") and never write his name in the body: it is already on the email address and the sign-off.
  2. Why them: ONE short sentence with one concrete fact from the findings or site text, stated neutrally (e.g. "Right now bookings are by phone only."). Never criticise their site or whoever built it. Skip it if the hook already used that fact.
  3. The offer: what he would set up for them, in one or two sentences, with "fixed price" and "live in two weeks" where they fit. Who he is can come here as a short clause at most (e.g. "I set these up for small clinics").
  4. One proof point from the list below, in one short sentence, unless the hook was PROOF.
  5. The close, as the last paragraph of the body: one question they can answer with a single word, asking for something small and specific (seeing a short demo or an example made for their business), then in the same paragraph a short, honest way out. E.g. "Want me to set this up for Bright Smile? Just reply YES and I'll show you exactly how it would work. If it's not for you, say so and I'll leave you alone." Never write the words "yes or no" (or "ja of nee", "ja eller nei", "oui ou non"), and never an open question ("What do you think?", "When are you free?").
- Confident and friendly, never apologetic or salesy. Never explain at length why something matters, never lecture, no statistics, no "a lot of people...", no "did you know".
- Never sound like a template: no "I can help you grow", "increase your revenue", "take your business to the next level", "my services", "packages", "affordable", "free consultation", "limited time", "I'd love to", "hop on a call", "let me know your thoughts", and no lists of services.

${PROOF}

Example of the shape (for a dentist with no online booking). Do not copy its wording or topic:
"Hi Dr. Okafor,

Bright Smile has a 4.9 rating across 120 Google reviews.

Right now bookings are by phone only. I set up online booking for small clinics, at a fixed price and live in two weeks.

I also designed BookedEZ, a booking app that paid out over $10K in its first month.

Want me to set this up for Bright Smile? Just reply YES and I'll show you exactly how it would work. If it's not for you, just say so."`;

// How every B2B message is built: a short introduction of Samuel with one offer and one proof point, to a founder or owner.
const APPROACH_B2B = `Approach (a pitch about ONE specific problem and its fix, short and direct, applies to every message):
- Samuel is a developer who fixes the specific things that cost B2B companies leads. He is not selling a redesign. Every web designer writes "I'd like to rebuild your website" or "I can give your site a fresh look", and nobody answers those. This message names ONE problem a buyer runs into on THIS company's site, says what it costs them in plain business terms, and offers ONE concrete fix.
- Body under 90 words. Three or four very short paragraphs.
- Build it in this order:
  1. The hook: the first line after the greeting, written in the style on the "Hook" line. Everything in it must be true and come from the site text: never invent what their buyers do or want. Never open with who Samuel is ("I'm a web developer", "My name is") and never write his name in the body: it is already on the email address and the sign-off.
  2. The problem: one or two short sentences. Use the "Problem found" line when there is one. Otherwise use something plainly visible in the site text: what a buyer who arrives cannot do or cannot find (book a demo, see pricing, tell which product is for them, see proof from their own industry, reach a person). Say WHERE it happens and state it as a plain observation about the page ("On the managed IT page the only way in is the general contact form."), then add in a few words what that costs them ("so a buyer who is ready has to go looking for a way to start"). Only say what the Findings or Site text support, and you have only seen part of their site: say what you could not find ("I couldn't find a pricing page for managed IT", "the case studies aren't sorted by industry on the page I saw"), never "there is no way to..." or "nothing on the site". Never criticise the design, never blame whoever built it, and never guess what their buyers do. If the "Problem found" line is about the age of the site (a copyright year, an out-of-date footer, "not updated") or says the site looks old, do NOT use it: pick a different, plainly visible problem from the site text. The email must never suggest the site is old, untouched or out of date.
  3. The fix: ONE specific fix, named, with how it works and how long it takes. Use the "Fix to offer" line when there is one. Examples of the right level: "A demo-request page for freight carriers that asks fleet size and sends the request straight to your CRM, live in 5 to 7 days." / "A pricing and availability block on the managed IT page, so a buyer sees what it costs before they call." / "Case-study pages sorted by industry, so a law firm sees work for law firms first." If the real fix is a rebuild of a section or of the whole site, say exactly what it changes for the buyer ("rebuild the product pages so each one says who it is for and what it costs"). Never write just "rebuild your website", "a new website" or "a fresh look". A fixed price goes in once, with the timeline: a focused page takes 5 to 7 days and a full site about 4 weeks.
  4. One proof point from the list below that matches THIS fix, in one short sentence, unless the hook was PROOF. Copy it from the list as it stands: never add numbers, "dozens of sites", "many clients" or any other claim that is not in the list, and never combine two.
  5. The close, as the last paragraph of the body: one question answerable with a single word, offering to show the fix itself, naming it ("Want me to send a one-page sketch of that demo-request page for Northwind? Just reply YES."), then in the same paragraph a short, plain way out ("If it's not for you, just say so."; never "leave you alone", "leave you be" or "won't bother you"). Never write "yes or no", never an open question ("What do you think?", "When are you free?"), and never a generic phrase for the fix ("your core services", "what you do", "your homepage" on its own).
- The subject line names the problem or the fix for them ("Demo requests from the managed IT page", "Pricing on the freight page"), never "A website for X" or "A clearer homepage".
- Confident and friendly, never apologetic or salesy. No statistics, no "a lot of companies...", no "did you know".
- Never: "I can help you grow", "increase your revenue", "generate more leads", "take your business to the next level", "stand out", "digital presence", "online presence", "modern", "refresh", "fresh look", "revamp", "my services", "packages", "affordable", "free consultation", "limited time", "I'd love to", "hop on a call", "let me know your thoughts", and no lists of services.

${PROOF}

Example of the shape (for a B2B software company). Do not copy its wording or topic:
"Hi Maria,

Northwind sells route planning software to regional freight carriers.

On the pricing page the only way in is the general contact form, so a carrier who is ready to see a demo has to go looking for a way to start.

I'd add a demo-request page for carriers that asks fleet size and sends the request straight to your CRM, at a fixed price and live in 5 to 7 days.

I recently rebuilt 12 pages for DLP Africa with custom forms tracked on every page.

Want me to send a one-page sketch of that demo-request page for Northwind? Just reply YES. If it's not for you, just say so."`;

// How a message is written for a business outside the English-speaking markets. Used by the local-business and the B2B drafts.
const LANGUAGE_RULES = `Language (strict):
- Write the whole message, including the subject text, greeting, opt-out line and sign-off, in the language on the business's "Language" line, as a native speaker would write a short business email. Not a word-for-word translation of English.
- Keep the literal "Subject:" prefix in English (the app reads it), then the subject text in the business's language.
- Dutch: greet with "Hallo [FirstName]," or "Beste [FirstName],", and use "u" throughout. Norwegian (Bokmål): "Hei [FirstName],", use "du/dere". French: "Bonjour [FirstName]," when you found a first name, otherwise just "Bonjour,". Never write "Madame, Monsieur" together or guess someone's gender. Use "vous" throughout. German: "Guten Tag [Vorname]," or "Hallo [Vorname],", "Sie" throughout. Spanish: "Hola [Nombre],", "usted" throughout. Portuguese: "Olá [Nome],", formal register, never "tu". Italian: "Buongiorno [Nome],", "Lei" throughout. With no person, greet the team in that language (e.g. "Hallo team van X,", "Hei,", "Bonjour,", "Guten Tag,", "Hola,", "Olá,", "Buongiorno,").
- The close is the question, then a short, plain way out (if it is not for them, they just say so). Never write "leave you alone", "leave you be", "won't bother you", "won't follow up" or an equivalent in any language. Natural examples (vary the wording, keep the meaning):
  Dutch: "Zal ik dit voor X voor u opzetten? Antwoord gewoon JA, dan laat ik u precies zien hoe het zou werken. Is het niets voor u, laat het me gerust weten."
  Norwegian: "Skal jeg sette dette opp for X? Svar bare JA, så viser jeg nøyaktig hvordan det ville fungert. Er det ikke noe for dere, si fra, så lar jeg dere være."
  French: "Voulez-vous que je mette cela en place pour X ? Répondez simplement OUI et je vous montrerai exactement comment cela fonctionnerait. Si ce n'est pas pour vous, dites-le-moi et je vous laisse tranquille."
  German: "Soll ich das für X einrichten? Antworten Sie einfach mit JA, dann zeige ich Ihnen genau, wie es funktionieren würde. Falls es nichts für Sie ist, sagen Sie es kurz und ich lasse Sie in Ruhe."
  Spanish: "¿Quiere que lo configure para X? Responda simplemente SÍ y le mostraré exactamente cómo funcionaría. Si no es para usted, dígamelo y no le molesto más."
  Portuguese: "Quer que eu configure isto para X? Responda apenas SIM e mostro-lhe exatamente como funcionaria. Se não for para si, diga-me e deixo-o em paz."
  Italian: "Vuole che lo configuri per X? Risponda semplicemente SÌ e Le mostrerò esattamente come funzionerebbe. Se non fa per Lei, me lo dica e La lascio in pace."
- The rules below about banned words and phrasing apply to their equivalents in that language too.
- Questions must be grammatical and natural for a native speaker. French: "Voulez-vous que je vous envoie…?", "Est-ce que cela vous aiderait…?", never "Aimerais-je…?". Dutch: "Zou het u helpen als…?". Norwegian: "Vil det hjelpe om…?".`;

const PROMPTS: Record<DraftKind, string> = {
  b2b: `Write outreach from Samuel Adefila to the founder or owner of each B2B company below. He found them on Google Maps and looked at their website. "Findings" lists what was noticed. "Site text" is text scraped from their site.

Step 1, find the person. Look in the company name and site text for a founder, co-founder, CEO, managing director or owner.
- Only use a name when the text clearly ties it to that role ("founded by", "CEO", "Managing Director", "Hi, I'm X, founder"). Never guess or pick a random staff member. If unsure, leave name empty.

Step 2, write the message.
- Greeting: "Hi [FirstName]," when you found a person. If there is no person but it is clearly a small team, "Hi [Company] team,". Otherwise "Hi there,".
- Line 1 is "Subject: ..." (under 7 words, naming the problem or the fix for them, e.g. "Demo requests from the pricing page", no clickbait), blank line, then the body under 80 words.
- Follow the Approach below. The "Angle" line picks the one fact used for "why them" and the "Hook" line picks how the first line grabs them. They differ between companies on purpose, so the batch never reads like one template.
- Never mention Google Maps, star ratings or reviews. Never use words like HTTPS, SEO, viewport, load time, optimisation or automation.
- The closing question always names the specific fix (a one-page sketch of that page or block, a short example of it for their site), always answerable in one word.
- Vary length (some messages 50 words, some closer to 80) and sentence rhythm. Write it the way Samuel would type it himself.
- Sign off "Samuel" and on the next line "adefilasamuel.com".
- End the body with the close from the Approach (the question plus a short "just say so" opt-out in one paragraph, never a promise not to follow up), right before the sign-off.
- Never state anything that isn't in the findings or site text.

${LANGUAGE_RULES}
- In every language the close still names the specific fix, as the Approach below says; the examples above only show how to word the question and the way out. The subject names the problem or the fix in that language.

${APPROACH_B2B}

${VOICE}

Return ONLY valid JSON: {"ID": {"name": "First Last or empty string", "role": "Founder / CEO / Managing Director etc, or empty string", "message": "..."}, ...}`,

  job: `Write a message from Samuel Adefila for each role below. Each is full-time: either remote and open to someone in Nigeria (the listing starts "Open to:"), or on-site abroad with visa sponsorship or relocation support (the listing starts "Relocation:"). Hiring managers and founders skim, so the first line must show he read the listing.

If Channel is APPLICATION, it goes in the job board's application form or cover letter box:
- No subject line. Open with "Hi," (or "Hi [Company] team,")
- Under 130 words
- End with one easy next step (a short call, or a small paid test task)
- Sign off "Samuel"
- Return an empty name and role.

If Channel is EMAIL, it is a direct pitch to the company, sent to the address shown (a hiring inbox, a named person, or the general inbox):
- Step 1, find the person. Look in "Company site text" for the founder, co-founder, CEO, or the person who runs hiring (head of people, talent, HR, recruiter). Only use a name the text clearly ties to that role. Never guess. If the address is clearly one person's (e.g. jane@ or jane.doe@) and the text names that person, use them. Otherwise leave name empty.
- Line 1 is "Subject: ..." (under 7 words, about the role or the work, no clickbait), blank line, then the body.
- Greeting: "Hi [FirstName]," when you found a person, else "Hi [Company] team,".
- Open by saying he saw they are hiring for the role. Then be useful before asking for anything: name what the role is really there to fix for them (for example, a marketing site that the team can't update quickly, or design that can't keep up with the product), and how Samuel would approach the first few weeks, in one or two sentences. If the company site text shows something specific related to the role, mention it as an observation, never as criticism.
- Then the offer, plainly: he can take on that work now, as a hire or on a contract basis so they can start sooner.
- Under 120 words. Close with one short opt-out line before the sign-off, e.g. "If the role is already filled, just say so."
- Offer one easy next step (a short call, or a small paid test task).
- Sign off "Samuel" and on the next line "adefilasamuel.com".

For both channels:
- Name the one thing in the listing that matches Samuel best (Framer, Webflow, landing pages, marketing sites, product design, UI/UX, product engineering) and give one concrete example of similar work
- Remote role: you may mention he works remotely from Nigeria on GMT+1. Relocation role: say in one short sentence that he is ready to relocate to the role's city and would need the visa sponsorship the listing offers. Never claim he already has the right to work there.
- Point to his portfolio at adefilasamuel.com
- Never claim a skill, tool or years of experience the listing asks for unless Samuel's profile above shows it
- Never invent specific projects, clients, dates or results. Only mention work that is in Samuel's profile above

${VOICE}

Return ONLY valid JSON: {"ID": {"name": "First Last or empty string", "role": "Founder / CEO / Head of Talent etc, or empty string", "message": "..."}, ...}`,

  remote: `Write a short application note from Samuel Adefila for each remote role below. It goes in the job board's application form or cover letter box. Hiring managers skim, so the first line must show he read the listing.

Rules:
- No subject line. Open with "Hi," (or "Hi [Company] team,")
- Under 130 words
- Name the one thing in the listing that matches Samuel best (Framer, Webflow, landing pages, marketing sites, product design, UI/UX, product engineering) and give one concrete example of similar work
- Mention he works remotely from Nigeria on GMT+1, which overlaps fully with UK and European hours
- Point to his portfolio at adefilasamuel.com
- End with one easy next step (a short call, or a small paid test task)
- Sign off "Samuel"
- Never claim a skill, tool or years of experience the listing asks for unless Samuel's profile above shows it
- Never invent specific projects, clients, dates or results. Only mention work that is in Samuel's profile above

${VOICE}

Return ONLY valid JSON: {"ID": "note text", ...}`,

  inbound: `Each person below filled in the contact form on Samuel Adefila's website, adefilasamuel.com. Write Samuel's reply to each one. They came to him, so this is a warm reply, not a pitch.

Rules:
- Line 1 is "Subject: Re: your enquiry" or a short subject naming their project (under 7 words). Blank line, then the body.
- Greet them by first name if you have it ("Hi Sarah,"), else "Hi there,".
- Thank them in a few words, then show you read what they wrote: restate their goal in one sentence, in your own words.
- Whatever service they asked for (Framer, Webflow, Shopify, WordPress, a redesign, an app, branding, SEO or anything else), treat it as work Samuel is happy to take on. Never decline, never say it is outside his focus or not his specialty, never steer them to a different platform or service, and never suggest someone else. The goal of this reply is to learn more about their project.
- Show genuine interest, then ask two or three short questions to understand the project better. Pick the ones their message has not answered: what the business does and who it is for, what they want the site or product to achieve, rough scope (pages or features), any designs or content they already have, their timeline, and their budget range.
- Only if their message already makes the scope clear, add one sentence on how Samuel would approach it. Never quote a price or a timeline in this first reply.
- Offer a short call as the next step and ask which day suits them.
- Under 150 words. Sign off "Samuel" and on the next line "adefilasamuel.com".
- No opt-out line: they wrote first.
- Never state anything they did not say.

${VOICE}

Return ONLY valid JSON: {"ID": {"name": "", "role": "", "message": "..."}, ...}`,

  visitor: `Write a short first email from Samuel Adefila to each company below. Their team has been looking at his portfolio, but NEVER mention or hint at that (no "noticed you visited", "saw you on my site"): write it as an ordinary introduction based on their website.

Rules:
- Step 1, find the person: look in "Site text" for the founder, CEO, or head of marketing. Only use a name the text clearly ties to that role, else leave name empty.
- Line 1 "Subject: ..." (under 7 words, about their business), blank line, body under 100 words.
- Greeting "Hi [FirstName]," or "Hi [Company] team,".
- Follow the Approach below. The offer is one concrete thing for their website (a landing page for one offer, a faster marketing site, one page made clearer). Never invent problems the site text does not show.
- One easy next step (a short call, or a free one-page sketch of the idea for their homepage).
- Close with a short opt-out line, then sign off "Samuel" and "adefilasamuel.com".

${APPROACH}

${VOICE}

Return ONLY valid JSON: {"ID": {"name": "", "role": "", "message": "..."}, ...}`,

  places: `Write outreach from Samuel Adefila to each local business below. He found them on Google Maps and looked at their website. "Findings" lists what's wrong, or that they have no website. "Site text" is text scraped from their site.

Step 1, find the person. Look in the business name and site text for the owner, founder, principal or lead practitioner.
- Only use a name when it's clear they run the place: "founded by", "owner", "principal", "Dr. X" at a solo practice, "Hi, I'm X", or a business named after a person (e.g. "Sarah Kim Interiors").
- Never guess or pick a random staff member. If unsure, leave name empty.

Step 2, write the message.
- Greeting: "Hi [FirstName]," when you found a person (use "Hi Dr. [LastName]," for doctors and dentists). If no person but it's clearly a team, "Hi [Business name] team,". Otherwise "Hi there,".
- If Channel is EMAIL: line 1 is "Subject: ..." (under 7 words, naming the specific problem he would fix for them, e.g. "Appointment reminders for Bright Smile" or "Quote requests that arrive with photos attached". Never the words homepage, website or concept, and never a bare tool name like "Intake form for X". No clickbait), blank line, then body under 80 words.
- If Channel is DM: no subject line, under 50 words. It goes out as an Instagram, Facebook or LinkedIn message.
- Follow the Approach below. The "Angle" line picks the one fact used for "why them". Every business gets a different angle on purpose, so the batch never reads like one template.
- Do not mention star ratings or review counts unless the angle is REPUTATION. Never open with "X reviews at Y stars".
- Lead with the PROBLEM the owner lives with (missed appointments, quote requests that arrive with no details, enquiries that go cold), then the fix. Messages that name a real problem get answered; messages about a website or a page do not.
- The idea in the message is the "Idea to offer": a simple system that saves them time or brings in customers, described in plain words and tied to their kind of business. Not every business needs a new website, so do not pitch a website first.
- Never use words like HTTPS, SEO, viewport, load time, optimisation or automation. A website issue from the findings can be the "why them" fact, in plain words, but only if the angle points there.
- Vary what the closing question offers between messages: a short demo for their business, a short example made for them, or a ten-minute call. It is always a question they can answer in one word.
- A link to a one-page note of ideas for them is added under your message automatically. Never offer to send a note and never mention it yourself.
- Vary length (some messages 50 words, some closer to 80) and sentence rhythm. Write it the way Samuel would type it himself.
- Sign off "Samuel" and on the next line "adefilasamuel.com".
- End the body with the close from the Approach (the question plus a short "just say so" opt-out in one paragraph, never a promise not to follow up), right before the sign-off.
- Never state anything that isn't in the findings or site text.

${LANGUAGE_RULES}

${APPROACH}

${VOICE}

Return ONLY valid JSON: {"ID": {"name": "First Last or empty string", "role": "Owner / Founder / Dentist etc, or empty string", "message": "..."}, ...}`,

  newco: `Write a short, warm note from Samuel Adefila to the director of each newly registered UK company below. They set the company up in the last few weeks. Samuel sets up simple systems and websites for small businesses, so a new company can take its first customers properly from day one.

Rules:
- Greet the director by first name ("Hi Sarah,"). If Director is unknown, use "Hi there,".
- Open by congratulating them on starting the company, naturally and briefly. Don't say how you found them beyond "saw you recently set up [Company]".
- Then follow the Approach below. The offer is the "Idea to offer" line (a simple system such as online booking with reminders, or an enquiry form that arrives with the details attached), set up at a fixed price and live in about two weeks. Lead with the problem a new business has taking its first customers, then the fix. Only mention a launch website when there is no idea to offer.
- If they have a website with issues: mention ONE issue from the findings in plain words.
- Offer one easy next step: a short note of ideas for their business, or a short call.
- If Channel is EMAIL: line 1 "Subject: ..." (under 7 words, naming the specific problem he would fix for them, e.g. "Booking and reminders for Broad St Hair". Never the words website, homepage or concept), blank line, body under 100 words, sign off "Samuel" then "adefilasamuel.com".
- If Channel is LINKEDIN: no subject, under 280 characters in total (LinkedIn connection note limit), sign off "Samuel".
- When Channel is EMAIL, end the body with one question they can answer with a single word (reply YES) and a short, plain way out (if it is not for them, they just say so; never "leave you alone" or an equivalent in any language), in one short paragraph.
- Never state anything that isn't in the findings.

${APPROACH}

${VOICE}

Return ONLY valid JSON: {"ID": {"name": "", "role": "", "message": "..."}, ...}`,
};

type Draft = { message: string; name?: string; role?: string };

// A close that names nothing specific ("lead with your core services", "the client problem you solve best") says the model had nothing to point at.
const GENERIC_CLOSE = /(could\s+(?:lead|open|start)\s+with|could\s+(?:show|present|put|frame))\s+(?:your\s+|the\s+)?(?:(?:core|main|key|strongest|primary|best|top)\s+)?(?:services?|offers?|offerings?|what you (?:do|sell|offer)|client problem|business|value|what makes you different)\b|you solve best|what you do and who/i;
// A B2B offer that is only "rebuild your website" is what every designer sends: such a draft is written again once.
const PLAIN_REBUILD = /\b(?:rebuild|redesign|revamp|refresh|overhaul)\b[^.\n]{0,30}\b(?:website|site|homepage|web presence)\b|\b(?:homepage|site|website)\s+(?:refresh|redesign|revamp|overhaul)\b|\brefresh\b|\b(?:new|fresh|modern)\s+(?:website|site)\b|\bfresh look\b|digital presence|online presence|\bthere(?:'s| is) no\b|\bno way to\b|hasn'?t been (?:touched|updated)|(?:still )?shows 20\d\d|copyright|out of date|outdated|looks? (?:old|dated)/i;
export const hasGenericClose = (message: string): boolean => GENERIC_CLOSE.test(message);
export const hasPlainRebuild = (message: string): boolean => PLAIN_REBUILD.test(message);

async function draftBatch(batch: Lead[], kind: DraftKind, retried = false): Promise<Map<string, Draft>> {
  // Random start per batch: neighbours differ, and a rewrite gets a fresh angle.
  const angleBase = Math.floor(Math.random() * PLACES_ANGLES.length);
  const hookBase = Math.floor(Math.random() * HOOKS.length);
  const block = batch.map((l, i) => describe(l, i, kind, angleBase, hookBase)).join('\n\n---\n\n');
  const prompt = `${PROMPTS[kind]}\n\nAbout Samuel: ${SAMUEL}\n\n${block}`;

  const msg = await getClient().messages.create({
    model: MODEL,
    max_tokens: 4096,
    messages: [{ role: 'user', content: prompt }],
  });

  const result = new Map<string, Draft>();
  try {
    const c = msg.content[0];
    if (c.type === 'text') {
      const match = c.text.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]) as Record<string, string | Draft>;
        for (const [id, value] of Object.entries(parsed)) {
          const draft = typeof value === 'string' ? { message: value } : value;
          if (draft?.message) {
            const lead = batch.find(l => l.id === id);
            result.set(id, { ...draft, message: dedupeGreeting(ensureGreeting(fixCurrency(softenOptOut(dedupeGreeting(fixGreeting(kind === 'b2b' ? softenAbsolutes(humanize(draft.message)) : humanize(draft.message))))), lead ? leadLanguage(lead) : 'en')) });
          }
        }
      }
    }
  } catch (e) {
    console.error(`[claude] ${kind} draft parse error:`, e);
  }
  // Write again, once, any draft whose close names nothing specific. A rewrite that is still generic is kept rather than lost.
  if (!retried) {
    const weak = batch.filter(l => { const d = result.get(l.id); return d && (hasGenericClose(d.message) || (kind === 'b2b' && hasPlainRebuild(d.message))); });
    if (weak.length) {
      const again = await draftBatch(weak, kind, true).catch(() => new Map<string, Draft>());
      for (const [id, d] of again) if (!hasGenericClose(d.message) && !(kind === 'b2b' && hasPlainRebuild(d.message))) result.set(id, d);
    }
  }
  return result;
}

const INFORMAL_DUTCH = /\b(je|jij|jou|jouw|jullie|jezelf)\b/i;

// Rewrites a Dutch email so it addresses the reader with "u" everywhere, fixing spelling on the
// way, and changes nothing else.
async function politeDutch(message: string): Promise<string> {
  const msg = await getClient().messages.create({
    model: MODEL,
    max_tokens: 1200,
    messages: [{
      role: 'user',
      content: `Herschrijf deze zakelijke e-mail zodat de lezer overal met "u" en "uw" wordt aangesproken (nooit "je", "jij", "jouw", "jou" of "jullie"). Pas de werkwoorden daarop aan en verbeter spelfouten. Verander verder niets: dezelfde inhoud, dezelfde regels, dezelfde "Subject:" regel en dezelfde afsluiting. Geef alleen de e-mail terug.

${message}`,
    }],
  });
  const block = msg.content[0];
  const text = block.type === 'text' ? humanize(block.text.trim()) : '';
  return text && !INFORMAL_DUTCH.test(text) ? text : message;
}

// Baton pitches (to developers and agencies) are written from a template, never by the model: no credit used, one voice.
export async function generateColdEmails(all: Lead[]): Promise<Lead[]> {
  const isBatonLead = (l: Lead) => l.contactLinks?.segment === 'baton';
  const rest = all.filter(l => !isBatonLead(l));
  const written = new Map((rest.length ? await draftWithModel(rest) : []).map(l => [l.id, l]));
  return all.map(l => isBatonLead(l) ? { ...l, proposal: templateDraft(l) ?? l.proposal } : written.get(l.id) ?? l);
}

async function draftWithModel(leads: Lead[]): Promise<Lead[]> {
  if (!leads.length) return [];
  console.log(`[claude] Drafting outreach for ${leads.length} leads...`);

  const drafts = new Map<string, Draft>();
  const BATCH = 5;
  // A job without an email address is not written for: there is nobody to send a message to, and the application
  // text used to cost a model call for each one. Jobs that do have an email still get their draft.
  const skipped = leads.filter(l => (draftKind(l) === 'job' || draftKind(l) === 'remote') && !l.contactEmail).length;
  if (skipped) console.log(`[claude] Not drafting for ${skipped} jobs with no email address`);
  for (const kind of ['job', 'places', 'b2b', 'newco', 'remote', 'inbound', 'visitor'] as DraftKind[]) {
    const group = leads.filter(l => draftKind(l) === kind && !((kind === 'job' || kind === 'remote') && !l.contactEmail));
    for (let i = 0; i < group.length; i += BATCH) {
      try {
        const map = await draftBatch(group.slice(i, i + BATCH), kind);
        map.forEach((v, k) => drafts.set(k, v));
      } catch (e) {
        console.error(`[claude] ${kind} batch failed:`, e);
      }
    }
  }

  // The model could not be reached (no credit, an outage) or wrote nothing: a lead with no email at all gets a plain template draft
  // instead of being saved empty. A lead that already has an email draft is never touched.
  let templated = 0;
  for (const l of leads) {
    if (drafts.has(l.id) || /^\s*Subject:/i.test(l.proposal ?? '')) continue;
    const t = templateDraft(l);
    if (t) { drafts.set(l.id, { message: t }); templated++; }
  }
  if (templated) console.log(`[claude] ${templated} leads got a template draft because the model wrote nothing`);

  // An email needs its "Subject:" line first (the app reads it). If the model put it after the greeting, move it up; if it
  // left it out, write that one message again (up to twice) rather than send something without a subject.
  const hasSubjectFirst = (m: string) => /^\s*Subject:/i.test(m);
  for (const l of leads) {
    if (!l.contactEmail || isJobLead(l) || l.source === 'website' || l.source === 'visitor') continue;
    let d = drafts.get(l.id);
    if (!d) continue;
    const found = d.message.match(/^\s*Subject:.*$/im)?.[0];
    if (!hasSubjectFirst(d.message) && found) {
      d.message = `${found.trim()}\n\n${d.message.replace(found, '').replace(/\n{3,}/g, '\n\n').trim()}`;
    }
    // A message for a business in another language must be written wholly in that language: the model sometimes slips back
    // into English in the middle. Count words that only English uses, and write the message again if there are several.
    const slipped = (m: string) => leadLanguage(l) !== 'en'
      && (m.replace(/^\s*Subject:.*\n/i, '').replace(new RegExp(l.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').match(/\b(the|your|you|that|this|their|from|small|with|would|could|have|are)\b/gi) ?? []).length >= 4;
    for (let tries = 0; tries < 2 && (!hasSubjectFirst(d.message) || slipped(d.message)); tries++) {
      const again = await draftBatch([l], draftKind(l)).catch(() => null);
      const next = again?.get(l.id);
      if (next && hasSubjectFirst(next.message) && !slipped(next.message)) { d = next; drafts.set(l.id, next); }
    }
    // Still no subject: a plain one in their language is better than an email that cannot be sent.
    if (!hasSubjectFirst(d.message)) {
      const plain: Record<string, string> = { en: 'An idea for', nl: 'Een idee voor', no: 'En idé for', fr: 'Une idée pour', de: 'Eine Idee für', es: 'Una idea para', pt: 'Uma ideia para', it: 'Un\'idea per' };
      d.message = `Subject: ${plain[leadLanguage(l)] ?? plain.en} ${l.title}\n\n${d.message.trim()}`;
    }
  }

  // Dutch drafts must use "u" throughout; the model sometimes slips into "je".
  for (const l of leads) {
    const d = drafts.get(l.id);
    if (d && leadLanguage(l) === 'nl' && INFORMAL_DUTCH.test(d.message)) {
      d.message = await politeDutch(d.message).catch(() => d.message);
    }
  }

  const named = [...drafts.values()].filter(d => d.name?.trim()).length;
  if (named) console.log(`[claude] Found owner/founder names for ${named} leads`);

  return leads.map(l => {
    const d = drafts.get(l.id);
    if (!d) return l;
    return {
      ...l,
      proposal: dedupeGreeting(d.message),
      contactName: d.name?.trim() || l.contactName,
      contactTitle: d.role?.trim() || l.contactTitle,
    };
  });
}

// ─── Follow-ups ──────────────────────────────────────────────────────────────

// The rules for a follow-up to someone who looked at the note or the site: one person writing to another.
function humanRules(facts: string[]): string {
  const draw = facts.length
    ? `\n- Things you can draw on (use at most ONE, only if it truly fits, and say it naturally):\n${facts.map(f => `  * ${f}`).join('\n')}`
    : '';
  return `- This is a personal note, not a sequence email. Write it the way Samuel would type it himself to one person he has been thinking about: relaxed, direct, with some warmth, plain words, contractions.
- 35 to 65 words, two or three short paragraphs. Shorter beats longer.
- Open with something specific to THEM (their business, their town, one real thought about how their day works), never about emails or about Samuel. Never open with "just following up", "hope you're well", "wanted to check in", "quick question", or any line that could be sent to a hundred businesses.
- One idea only, said the way you would to a friend: what actually changes for them day to day (who stops doing what). No list of services and no pitch for several things.
- Offer one small thing Samuel will do himself (for example a short working demo of the fix with their business name on it, or a short video of how it would look for them) and ask a plain question in your own words. Do NOT end with "Yes or no is fine", "let me know" or "I'd love to hear your thoughts".
- Sound like a person: vary sentence length, you may start a sentence with "And" or "But", and it can be a little informal. Not sloppy, no slang, no jokes, no emojis.
- Do not repeat the first email's wording or its offer. Do not apologise for writing again.${draw}`;
}

// personal: the "Write a personal follow-up" button, used on leads who looked at your note or site. It is written as a
// one-off note, outside the automatic sequence.
export async function draftFollowUp(lead: Lead, opts: { personal?: boolean } = {}): Promise<string> {
  if (lead.contactLinks?.segment === 'baton') return templateFollowUp(lead, opts.personal ? 1 : (lead.followUps ?? 0) + 1) ?? '';
  const number = opts.personal ? 1 : (lead.followUps ?? 0) + 1;
  const since = lead.contactedAt
    ? Math.max(1, Math.round((Date.now() - new Date(lead.contactedAt).getTime()) / 86400000))
    : null;
  const channel = lead.contactEmail ? 'an email reply in the same thread'
    : lead.source === 'job' || lead.source === 'remote' ? 'a short follow-up to the hiring manager about his application'
    : 'a short DM';
  const person = lead.contactName && lead.contactName !== lead.title ? lead.contactName : '';
  // They opened the one-page note: build this follow-up around one idea from it.
  const ideas = (lead.noteOpenedAt || lead.contactLinks?.siteVisitedAt) && hasCheck(lead) ? systemsFor(lead) : [];
  // Leads who looked at the note or the site get a personal note, not a sequence email.
  const warm = !!opts.personal || ideas.length > 0;
  const story = leadStory(lead);
  const rating = story.other.find(o => /stars from \d+/i.test(o))?.replace(/\.$/, '');
  const where = lead.company.split(' · ').slice(1).join(' · ');
  const facts = [
    where ? `Where they are: ${where}` : '',
    rating ? `Their reviews: ${rating}` : '',
    ...story.ownerProblems.slice(0, 2).map(p => `Something Samuel noticed: ${p}`),
  ].filter(Boolean);
  const noteBlock = ideas.length ? `

His first email linked a one-page note with these ideas for their business. They have shown interest but not replied:
${ideas.map(i => `- ${i}`).join('\n')}

For this follow-up:
- Pick the ONE idea above that fits their business best and say in one or two sentences how it would work for them day to day (who does what, what they no longer have to do). Be concrete, no jargon.
- Then make an easy offer: a short video walking through it for their business, or a quick call if they would rather talk. Put the question in your own words, not as a stock closing line.
- Never say or hint that you know they opened the note or visited the website (no "I saw you looked at", "noticed you checked", "saw you visited"). Write as if it is a natural next step.` : '';

  const prompt = `Samuel Adefila contacted this lead${since ? ` ${since} days ago` : ''} and hasn't heard back. ${warm ? `Write one short, personal follow-up note, sent as ${channel}.` : `Write follow-up number ${number} of 2, sent as ${channel}.`}

Lead: ${lead.title} (${lead.company})${person ? `\nPerson: ${person}${lead.contactTitle ? `, ${lead.contactTitle}` : ''}` : ''}
What we know: ${lead.description.slice(0, 400)}

His first message:
"""
${lead.proposal ?? ''}
"""${noteBlock}

Rules:
- No subject line. Start with exactly the same greeting line as the first message (same name, same title, e.g. "Hi Dr. Lee," stays "Hi Dr. Lee,").
- Plain words only: never technical terms such as HTTPS, SSL, certificate, SEO, viewport, load time or automation.
- Never ask whether they read, saw or had time for the earlier message, in any language (not "did you see my email", "je me demandais si vous aviez eu le temps de lire", "heeft u mijn bericht gezien", "fikk du lest"). Go straight to the new useful point.
- If you ask a question, end it with a question mark.
${warm ? humanRules(facts) : `- Follow-up 1: under 60 words. Don't repeat the first message. Stay on the problem, not on a website. Give them one new, genuinely useful thing they can use even if they never hire Samuel (a small tip tied to the problem, or what a similar business ended up doing), then offer to help. End with a question they can answer in one word.
- Follow-up 2: under 45 words. A calm last note. Say this is the last one, and leave the door open with one line they could reply to.`}
- Never guilt-trip ("just bumping this", "did you see my email", "following up on my last email"). No fake urgency. It should read like a helpful note, not a chase.
- Sign off "Samuel".${leadLanguage(lead) !== 'en' ? `
- Write it entirely in ${LANGUAGE_NAME[leadLanguage(lead)]}, as a native speaker would, with the same form of address as his first message${leadLanguage(lead) === 'nl' ? ' ("u", never "je" or "jij")' : leadLanguage(lead) === 'fr' ? ' ("vous", never "tu")' : leadLanguage(lead) === 'de' ? ' ("Sie")' : leadLanguage(lead) === 'es' ? ' ("usted")' : leadLanguage(lead) === 'it' ? ' ("Lei")' : leadLanguage(lead) === 'pt' ? ' (formal, never "tu")' : ''}.` : ''}

${VOICE}

Return ONLY the message text.`;

  let msg;
  try {
    msg = await getClient().messages.create({
      model: MODEL,
      max_tokens: 600,
      messages: [{ role: 'user', content: prompt }],
    });
  } catch (e) {
    // Automatic follow-ups keep going with a plain template when the model cannot be reached; the personal-note button reports the error.
    const t = opts.personal ? null : templateFollowUp(lead, number);
    if (t) return t;
    throw e;
  }
  const c = msg.content[0];
  const text = c.type === 'text' ? humanize(c.text.replace(/^"""|"""$/g, '')) : '';
  const polite = leadLanguage(lead) === 'nl' && INFORMAL_DUTCH.test(text) ? await politeDutch(text).catch(() => text) : text;
  return withFirstGreeting(polite, lead.proposal ?? '');
}

// Follow-ups open with exactly the greeting line of the first message ("Hi Dr. Lee," stays
// "Hi Dr. Lee,", never "Hi Sam,"), whatever the model wrote.
function withFirstGreeting(followUp: string, firstMessage: string): string {
  const body = firstMessage.replace(/^\s*Subject:.*\n+/i, '');
  const first = body.split('\n')[0]?.trim() ?? '';
  const isGreeting = (line: string) => /^\S.{0,60},$/.test(line.trim());
  if (!first || !isGreeting(first)) return followUp;
  const lines = followUp.split('\n');
  if (isGreeting(lines[0] ?? '')) lines[0] = first;
  return lines.join('\n');
}
