// No full key value may reach a log, an alert or the database.

// Shapes of the keys of the common AI vendors, plus any long bearer-like token.
const KEY_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI, Anthropic (sk-ant-…), OpenRouter (sk-or-…)
  /\bfw_[A-Za-z0-9]{16,}\b/g, // Fireworks
  /\bxai-[A-Za-z0-9]{16,}\b/g, // xAI
  /\bAIza[A-Za-z0-9_-]{30,}\b/g, // Google
  /\bgsk_[A-Za-z0-9]{16,}\b/g, // Groq
  /\b[A-Za-z0-9]{40,}\b/g, // any other long token
];

export function tail4(secret: string): string {
  return secret.length > 8 ? `…${secret.slice(-4)}` : '…';
}

/** Replace anything that looks like a key with its last 4 characters. */
export function scrub(text: string): string {
  let out = text;
  for (const re of KEY_PATTERNS) out = out.replace(re, (m) => tail4(m));
  return out;
}
