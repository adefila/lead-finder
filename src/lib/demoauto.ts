import type { Lead } from '@/types/lead';
import { isB2B, isBusinessPitch, isJobLead } from '@/lib/leadview';

// Whether a lead is due an automatic demo (nothing builds them any more; a demo is made only with the button on a lead's page): a business lead that has an email gets a demo without anyone pressing a button.
// A site we can read is scanned; no site (or an unreadable one) gets a neutral concept from the name and place.
// An automatic demo goes straight to "approved". If it cannot be built safely, the email keeps the one-page note.

const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export function wantsDemo(l: Lead): boolean {
  // Off unless AUTO_DEMOS=true is set in Vercel: until then demos are built only with the button in a lead's page.
  if (process.env.AUTO_DEMOS !== 'true') return false;
  if (isJobLead(l) || l.source === 'website' || l.source === 'visitor') return false;
  if (!(isBusinessPitch(l) || isB2B(l))) return false;
  if (!l.contactEmail) return false;
  if (l.contactLinks?.demo) return false;
  if (!['new', 'queued', 'approved'].includes(l.status ?? 'new')) return false;
  const tried = l.contactLinks?.demoTried ? Date.parse(l.contactLinks.demoTried) : 0;
  return !(tried && Date.now() - tried < RETRY_AFTER_MS);
}
