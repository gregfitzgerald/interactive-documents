// The one place the server talks to Claude. Every call asks for JSON that
// matches a schema, so callers get an object back or an error, never prose to parse.
//
// Credentials come from the environment the way the Anthropic SDK resolves
// them: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or a profile saved by
// `ant auth login`. With none of those, AI features are switched off and the
// rest of the app works as before.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MODEL = process.env.AI_MODEL || 'claude-opus-5-5';
// Models whose safety classifiers can decline a request and that accept a server-side fallback.
const HAS_FALLBACK = /^claude-(fable|mythos|opus-5|sonnet-5-5)/.test(MODEL);

class AiError extends Error {}

let client = null;
let fake = null; // tests replace the model with a function

function credentialsPresent() {
  if (process.env.AI_DISABLED === '1') return false;
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return true;
  try {
    return fs.readdirSync(path.join(os.homedir(), '.config', 'anthropic', 'credentials')).length > 0;
  } catch {
    return false;
  }
}

function enabled() {
  return Boolean(fake) || credentialsPresent();
}

/**
 * One request to the model. `system` is a string or an array of text blocks,
 * `messages` the conversation, `schema` the JSON Schema the reply must match.
 * Resolves to the parsed object; rejects with AiError when no usable reply came back.
 */
async function generate({ system, messages, schema, effort = 'low', maxTokens = 8000 }) {
  if (fake) return fake({ system, messages, schema });

  const Anthropic = require('@anthropic-ai/sdk');
  client ??= new Anthropic();

  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    system,
    messages,
    output_config: { effort, format: { type: 'json_schema', schema } },
    ...(HAS_FALLBACK && { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
  });

  if (response.stop_reason === 'refusal') throw new AiError('The model declined this request');
  if (response.stop_reason === 'max_tokens') throw new AiError('The reply was cut off');

  const text = response.content.filter(block => block.type === 'text').map(block => block.text).join('');
  try {
    return JSON.parse(text);
  } catch {
    throw new AiError('The reply was not valid JSON');
  }
}

module.exports = {
  AiError,
  MODEL,
  enabled,
  generate,
  /** Tests only: pass a function to stand in for the model, or null to remove it. */
  setFake(fn) { fake = fn; },
};
