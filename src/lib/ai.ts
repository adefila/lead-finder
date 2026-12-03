import Anthropic from '@anthropic-ai/sdk';

// One place that talks to the language model, so the rest of the app does not care which one it is.
// GEMINI_API_KEY set -> Google Gemini (free tier). Otherwise ANTHROPIC_API_KEY -> Claude. AI_PROVIDER=anthropic|gemini forces one.
// Gemini's free tier allows about 10 requests a minute, so calls are spaced out (see pace) instead of fired together.

const GEMINI_MODEL = process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
const CLAUDE_MODEL = 'claude-haiku-4-5-20251001';

export type Provider = 'gemini' | 'anthropic' | 'none';

export function provider(): Provider {
  const forced = process.env.AI_PROVIDER;
  if (forced === 'gemini' && process.env.GEMINI_API_KEY) return 'gemini';
  if (forced === 'anthropic' && process.env.ANTHROPIC_API_KEY) return 'anthropic';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
  return 'none';
}

let lastCall = 0;
const MIN_GAP_MS = Number(process.env.GEMINI_MIN_GAP_MS ?? 6500);
async function pace(): Promise<void> {
  const wait = lastCall + MIN_GAP_MS - Date.now();
  lastCall = Math.max(Date.now(), lastCall + MIN_GAP_MS);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}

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
    if (res.status === 429 || res.status >= 500) {
      // Rate limited or a hiccup: wait and try again.
      await new Promise(r => setTimeout(r, 8000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return (data.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('');
  }
  throw new Error('Gemini is busy or rate limited, try again later');
}

async function claude(prompt: string, maxTokens: number): Promise<string> {
  const msg = await new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }).messages.create({
    model: CLAUDE_MODEL,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }],
  });
  return msg.content.map(b => (b.type === 'text' ? b.text : '')).join('');
}

// The model's text answer to a prompt. Throws when no model is configured or it cannot be reached.
export async function ask(prompt: string, opts: { maxTokens?: number; json?: boolean } = {}): Promise<string> {
  const maxTokens = opts.maxTokens ?? 4096;
  const p = provider();
  if (p === 'gemini') return gemini(prompt, maxTokens, !!opts.json);
  if (p === 'anthropic') return claude(prompt, maxTokens);
  throw new Error('No AI key is set (GEMINI_API_KEY or ANTHROPIC_API_KEY)');
}
