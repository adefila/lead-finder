export interface ContactLinks {
  maps?: string;
  website?: string;
  linkedin?: string;
  twitter?: string;
  github?: string;
  instagram?: string;
  facebook?: string;
  register?: string;
  // Job leads: when we last looked for the company's website and email (not shown as a link).
  searched?: string;
  // Visits to adefilasamuel.com: from the tracked link in your emails, or an identified company network.
  siteVisitedAt?: string;
  siteVisits?: number;
  sitePages?: string[];
  // "b2b": a B2B company (founder or owner of a business that sells to other businesses). Pitched a website rebuild, not local systems.
  segment?: 'b2b' | 'baton';
  // B2B daily run: when this lead's website was read and checked.
  audited?: string;
  // The news headline (a raise or a launch) that put this company on the list.
  funding?: string;
  // Jobs: how well the job fits your uploaded profile (kept here so no database change is needed).
  // Set once a skipped job was brought back because it matched your profile, so skipping it again sticks.
  matchRestored?: true;
  // A website demo built for this lead: 'draft' until you approve it, then it replaces the note link in the email.
  demo?: 'draft' | 'approved';
  demoLook?: string;
  // 'reminders' = the appointment-reminders demo (a problem demo, no website concept); absent = a website concept.
  demoKind?: 'reminders';
  // 'site' = built from their website, 'generic' = no readable site so a neutral concept; demoTried = last failed automatic build.
  demoSource?: 'site' | 'generic';
  demoTried?: string;
  match?: { score: number; matched: string[]; missing: string[]; at: string };
}

export const LEAD_STATUSES = ['new', 'queued', 'approved', 'replied', 'won', 'lost', 'skipped'] as const;
export type LeadStatus = typeof LEAD_STATUSES[number];

export interface Lead {
  id: string;
  title: string;
  company: string;
  description: string;
  url: string;
  source: 'job' | 'places' | 'osm' | 'companies_house' | 'remote' | 'website' | 'visitor' | 'github';
  // Signed link to the lead's one-page website check (added by the API, not stored).
  checkUrl?: string;
  postedAt: string;
  createdAt?: string;
  score?: number;
  proposal?: string;
  // 'approved' means the lead has been contacted
  status?: LeadStatus;
  contactEmail?: string;
  contactName?: string;
  contactTitle?: string;
  contactPhone?: string;
  contactLinks?: ContactLinks;
  // When the lead was last touched (first contact or latest follow-up)
  contactedAt?: string;
  followUps?: number;
  // Auto-send (outbox)
  queuedAt?: string;
  lastSentAt?: string;
  sendSubject?: string;
  lastMessageId?: string;
  sendError?: string;
  autoSequence?: boolean;
  optedOut?: boolean;
  // One-page note: when a real person first opened it, last viewed it, and how often
  noteOpenedAt?: string;
  noteLastViewedAt?: string;
  noteViews?: number;
  // In-memory only during a cron run: visible text from the business's site, used to find the owner's name
  siteText?: string;
}
