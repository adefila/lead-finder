import Anthropic from '@anthropic-ai/sdk';
import { getCloudflareContext } from '@opennextjs/cloudflare';

// One place that talks to the language model, so the rest of the app does not care which one it is.
// Tried in this order, and a provider that fails (no credit, not allowed, down) is skipped for the next call:
//   1. Google Gemini      when GEMINI_API_KEY is set (its free tier needs the Google project to allow it)
//   2. Cloudflare Workers AI  through the Worker's `AI` binding: no key, a free daily allowance
//   3. Claude             when ANTHROPIC_API_KEY is set
// AI_PROVIDER=gemini|workers|anthropic forces one.

const GEMINI_MODEL = process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
const WORKERS_MODEL = process.env.WORKERS_MODEL ?? '@cf/openai/gpt-oss-120b';
const CLAUDE_MODEL = 'claude-haiku-4-5-20251001';

export type Provider = 'gemini' | 'workers' | 'anthropic';

type AiBinding = { run: (model: string, input: Record<string, unknown>) => Promise<{ response?: string } | string> };
function binding(): AiBinding | null {
  try { const b = (getCloudflareContext().env as unknown as { AI?: AiBinding }).AI; if (b) return b; } catch { /* not running in the Worker */ }
  // Outside the Worker (a local test): the same model through Cloudflare's REST API, when CF_ACCOUNT_ID and CF_AI_TOKEN are set.
  const acc = process.env.CF_ACCOUNT_ID, tok = process.env.CF_AI_TOKEN;
  if (!acc || !tok) return null;
  return {
    run: async (model, input) => {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acc}/ai/run/${model}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
      const j = await r.json() as { result?: { response?: string }; errors?: unknown };
      if (!r.ok || !j.result) throw new Error(`Workers AI REST ${r.status}: ${JSON.stringify(j.errors).slice(0, 160)}`);
      return j.result;
    },
  };
}

// A provider that has failed for a reason that will not fix itself during this run (403, no credit) is not tried again until the Worker restarts.
const dead = new Map<Provider, number>();
const isDead = (p: Provider) => (dead.get(p) ?? 0) > Date.now();

function chain(): Provider[] {
  const forced = process.env.AI_PROVIDER as Provider | undefined;
  if (forced === 'gemini' || forced === 'workers' || forced === 'anthropic') return [forced];
  const list: Provider[] = [];
  if (process.env.GEMINI_API_KEY) list.push('gemini');
  if (binding()) list.push('workers');
  if (process.env.ANTHROPIC_API_KEY) list.push('anthropic');
  return list;
}

// The provider that will answer the next call (first one in the chain that has not been marked dead).
export function provider(): Provider | 'none' {
  return chain().find(p => !isDead(p)) ?? chain()[0] ?? 'none';
}

let lastCall = 0;
const MIN_GAP_MS = Number(process.env.GEMINI_MIN_GAP_MS ?? 6500);
async function pace(): Promise<void> {
  const wait = lastCall + MIN_GAP_MS - Date.now();
  lastCall = Math.max(Date.now(), lastCall + MIN_GAP_MS);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}

class Permanent extends Error {}

// Why a provider was skipped, so a dry run can say why the answer came from a fallback.
export const notes: string[] = [];

async function gemini(prompt: string, maxTokens: number, json: boolean): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await pace();
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY! },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: maxTokens,
          temperature: 0.4,
          // The thinking tokens of 2.5 models count against the output limit: switch them off, these tasks are extraction and short writing.
          thinkingConfig: { thinkingBudget: 0 },
          ...(json ? { responseMimeType: 'application/json' } : {}),
        },
      }),
    });
    if (res.status === 429 || res.status >= 500) { await new Promise(r => setTimeout(r, 8000 * (attempt + 1))); continue; }
    if (res.status === 400 || res.status === 401 || res.status === 402 || res.status === 403) throw new Permanent(`Gemini ${res.status}: ${(await res.text()).slice(0, 160)}`);
    if (!res.ok) throw new Error(`Gemini ${res.status}`);
    const data = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return (data.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('');
  }
  throw new Error('Gemini is busy or rate limited');
}

async function workers(prompt: string, maxTokens: number): Promise<string> {
  const ai = binding();
  if (!ai) throw new Permanent('Workers AI is not available here');
  // gpt-oss models use the Responses format: `input` in, an `output` list out (a reasoning item, then the message). The thinking tokens count
  // against the output limit, so it is given room beyond what the answer needs.
  if (/gpt-oss/.test(WORKERS_MODEL)) {
    const r = await ai.run(WORKERS_MODEL, { input: prompt, max_output_tokens: maxTokens * 2 + 1200, reasoning: { effort: 'low' } }) as unknown as { output?: { type?: string; content?: { type?: string; text?: string }[] }[]; response?: string };
    const msg = (r?.output ?? []).filter(o => o.type === 'message').flatMap(o => o.content ?? []).filter(c => c.type === 'output_text').map(c => c.text ?? '').join('');
    if (!msg.trim()) throw new Error('Workers AI returned no answer (' + (r?.output ?? []).map(o => o.type).join(',') + ')');
    return msg;
  }
  const out = await ai.run(WORKERS_MODEL, { messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens, temperature: 0.4 });
  const res = typeof out === 'string' ? out : out?.response;
  if (!res) throw new Error('Workers AI returned nothing');
  // An answer that is JSON can come back already parsed, as an object.
  return typeof res === 'string' ? res : JSON.stringify(res);
}

async function claude(prompt: string, maxTokens: number): Promise<string> {
  try {
    const msg = await new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }).messages.create({ model: CLAUDE_MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] });
    return msg.content.map(b => (b.type === 'text' ? b.text : '')).join('');
  } catch (e) {
    if (/credit|billing|authentication|permission/i.test(String((e as Error).message))) throw new Permanent(String((e as Error).message).slice(0, 160));
    throw e;
  }
}

// The model's text answer to a prompt. Throws when no model is configured or every one of them fails.
export async function ask(prompt: string, opts: { maxTokens?: number; json?: boolean } = {}): Promise<string> {
  const maxTokens = opts.maxTokens ?? 4096;
  const list = chain();
  if (!list.length) throw new Error('No AI is configured (GEMINI_API_KEY, the AI binding, or ANTHROPIC_API_KEY)');
  let last: unknown = null;
  for (const p of list) {
    if (isDead(p) && list.some(x => !isDead(x))) continue;
    try {
      return p === 'gemini' ? await gemini(prompt, maxTokens, !!opts.json) : p === 'workers' ? await workers(prompt, maxTokens) : await claude(prompt, maxTokens);
    } catch (e) {
      last = e;
      if (notes.length < 8) notes.push(`${p}: ${String((e as Error).message).slice(0, 120)}`);
      if (e instanceof Permanent) { dead.set(p, Date.now() + 6 * 3600_000); console.warn(`[ai] ${p} is not usable now: ${(e as Error).message}`); }
    }
  }
  throw last instanceof Error ? last : new Error('The model could not be reached');
}
