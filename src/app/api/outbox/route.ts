import { NextRequest, NextResponse, after } from 'next/server';
import { hasTimerSecret, isAllowed } from '@/lib/session';
import { runOutbox } from '@/lib/outbox';
import { getOutboxLeads } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

async function runLane(lane: 'main' | 'baton', leads?: Awaited<ReturnType<typeof getOutboxLeads>>) {
  try {
    const result = await runOutbox(lane, leads);
    console.log(`[outbox${lane === 'baton' ? ':baton' : ''}]`, JSON.stringify(result));
    return result;
  } catch (e) {
    console.error(`[outbox${lane === 'baton' ? ':baton' : ''}] failed:`, e);
    return { error: (e as Error).message };
  }
}

// Your own mailbox and the Baton mailbox each send their own email on every tick, with their own limits.
async function run() {
  // One read of the waiting leads, shared by both lanes (each used to read them again).
  const leads = await getOutboxLeads();
  const main = await runLane('main', leads);
  const baton = await runLane('baton', leads);
  return { ...main, baton };
}

// Called every ~15 minutes by an external timer (Authorization: Bearer CRON_SECRET),
// or by the dashboard's "Send the next email now" button.
export async function GET(req: NextRequest) {
  if (!(await isAllowed(req))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  // The timer gives up after 30 seconds, so answer it straight away and do the work
  // after the response. A slow Gmail can then never make the timer report a failure.
  if (hasTimerSecret(req.headers.get('authorization'))) {
    after(run);
    return NextResponse.json({ accepted: true }, { status: 202 });
  }

  // The dashboard button waits for the real result so it can say what happened.
  const result = await run();
  return NextResponse.json(result, { status: 'error' in result ? 500 : 200 });
}
