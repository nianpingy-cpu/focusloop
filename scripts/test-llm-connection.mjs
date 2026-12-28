/**
 * Opt-in live adapter smoke test; excluded from the offline test suite and CI.
 * Credentials can come from the environment (CI/cloud) or an explicitly named env file.
 * Example: node scripts/test-llm-connection.mjs --env-file .env --provider compatible --model <model-id>
 *
 * A failing run prints the numeric HTTP status when there was one: `quota-exceeded` with a 402
 * says the account needs topping up, and a `bad-response` without a status says the provider's reply
 * broke the published contract. The two used to be the same line of output.
 */
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadEnvFile } from 'node:process';
import { parseArgs } from 'node:util';

/** Emit only the sanitized, machine-readable CLI result, one JSON object per line. */
function writeResult(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

// Only fixed adapter messages map to diagnostics. Unknown exception text, response bodies,
// credentials and URLs are never echoed, even when the transport supplies them in an error.
const diagnostics = new Map([
  ['Stream token limit reached', 'stream-token-limit'],
  ['Stream did not finish normally', 'stream-non-stop-finish'],
  ['Provider stream ended without DONE', 'stream-missing-done'],
  ['Empty provider stream', 'stream-empty'],
  ['Malformed SSE JSON', 'stream-invalid-json'],
  ['Invalid SSE record', 'stream-invalid-record'],
  ['Invalid SSE choices', 'stream-invalid-choices'],
  ['Stream model changed', 'stream-model-changed'],
  ['Stream reported output beyond token cap', 'stream-token-overshoot'],
  ['Invalid SSE choice', 'stream-invalid-choice'],
  ['Invalid SSE delta', 'stream-invalid-delta'],
  ['Invalid stream text', 'stream-invalid-text'],
  ['Stream output character limit exceeded', 'stream-character-limit'],
  ['Provider stream response unavailable', 'stream-unavailable'],
]);

const { values } = parseArgs({
  options: {
    provider: { type: 'string', default: 'compatible' },
    model: { type: 'string' },
    'env-file': { type: 'string' },
    'list-only': { type: 'boolean', default: false },
  },
});
if (!['deepseek', 'compatible'].includes(values.provider))
  throw new Error('Choose --provider deepseek or compatible');
if (values['env-file']) loadEnvFile(resolve(values['env-file']));
const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(join(root, 'apps/desktop/package.json'));
const { build } = require('esbuild');
const directory = await mkdtemp(join(tmpdir(), 'focusloop-live-llm-'));
try {
  const bundle = join(directory, 'adapter.mjs');
  await build({
    entryPoints: [join(root, 'packages/llm-provider/src/index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: bundle,
    tsconfig: join(root, 'apps/desktop/tsconfig.main.json'),
    logLevel: 'silent',
  });
  const { OpenAICompatibleProvider, fetchModelList } = await import(pathToFileURL(bundle).href);
  const deepseek = values.provider === 'deepseek';
  const apiKey = deepseek
    ? (process.env.FOCUSLOOP_DEEPSEEK_API_KEY ?? process.env.DEEPSEEK_API_KEY)
    : process.env.OPENAI_COMPATA_API_KEY;
  const baseUrl = deepseek
    ? (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1')
    : process.env.OPENAI_COMPATA_BASE_URL;
  const model =
    values.model ??
    (deepseek ? (process.env.DEEPSEEK_MODEL ?? 'deepseek-chat') : process.env.OPENAI_COMPATA_MODEL);
  if (!apiKey || !baseUrl || (!model && !values['list-only'])) {
    writeResult({
      provider: values.provider,
      ok: false,
      reason:
        'Configure credentials and base URL in the environment, and supply --model or a model environment variable',
    });
    process.exitCode = 1;
  } else {
    let phase = values['list-only'] ? 'discovery' : 'completion';
    let rejection;
    try {
      if (values['list-only']) {
        const models = await fetchModelList({ providerId: values.provider, apiKey, baseUrl });
        writeResult({
          provider: values.provider,
          discovery: true,
          modelCount: models.length,
          ...(model ? { requestedModelAvailable: models.some((item) => item.id === model) } : {}),
        });
      } else {
        if (!deepseek) {
          const models = await fetchModelList({ providerId: values.provider, apiKey, baseUrl }).catch(() => null);
          writeResult({ listed: models?.some((item) => item.id === model) ?? null });
        }
        const provider = new OpenAICompatibleProvider({
          providerId: values.provider,
          apiKey,
          baseUrl,
          model,
          timeoutMs: 30_000,
          async fetchImpl(url, init) {
            const response = await fetch(url, init);
            if (response.status === 400) {
              const body = await response.clone().text().catch(() => '');
              rejection = [
                'not a valid model', 'not valid', 'invalid', 'unknown', 'no longer', 'retired',
                'removed', 'disabled', 'not exist', 'not available', 'no such', 'not allowed',
                'unsupported', 'only', 'allowed', 'free', 'paid', 'providers', 'no endpoints',
                'not enabled', 'bad request', 'not registered', 'not compatible', 'required',
                'not accessible', 'not recognized', 'archived', 'not configured', 'identifier',
                'not active', 'not served', 'not a chat', 'model id', 'use ', 'not support',
                'not permitted', 'valid', 'request', 'parameter', 'error', 'code', 'type',
                'product', 'plan', 'available', 'support', 'route', 'found', 'exist', 'denied',
                'max_tokens', 'max_completion_tokens', 'temperature', 'unsupported_parameter',
                'model_not_found', 'invalid_model', 'model', 'deprecat', 'discontinued',
                'not supported', 'not found', 'unavailable', 'does not exist', 'permission',
                'quota', 'balance', 'credit', 'insufficient', 'expired', 'billing', 'payment',
                'limit', 'token', 'stream', 'messages', 'content', 'invalid_request_error',
                'api key', 'region', 'access', 'endpoint', 'policy', 'subscription',
                '余额', '额度', '欠费', '模型', '下架', '过期', '渠道', '权限', '套餐',
              ].filter((term) => body.toLowerCase().includes(term));
            }
            return response;
          },
        });
        const result = await provider.complete({ prompt: 'Reply with OK.', maxTokens: 64 });
        writeResult({
          provider: values.provider,
          model,
          ok: true,
          latencyMs: result.latencyMs,
          usage: result.usage,
        });
        phase = 'streaming';
        let characters = 0;
        let completed = false;
        for await (const event of provider.stream({ prompt: 'Reply with OK.', maxTokens: 64 })) {
          if (event.type === 'text') characters += event.text.length;
          else completed = true;
        }
        writeResult({
          provider: values.provider,
          model,
          streaming: completed && characters > 0,
          characters,
        });
        if (!completed || characters === 0) process.exitCode = 1;
      }
    } catch (error) {
      // No raw HTTP bodies, exception text, URLs or credentials leave this script. The status is a
      // number, not a payload, and it is what tells an empty account (402) apart from a provider
      // whose reply broke the contract — a distinction the reason alone does not always carry.
      const status = error?.status;
      const failure = {
        provider: values.provider,
        model,
        ok: false,
        reason: error?.reason ?? 'bad-response',
        phase,
        rejection,
        diagnostic: diagnostics.get(error?.message) ?? 'unclassified',
        ...(typeof status === 'number' ? { status } : {}),
      };
      writeResult(failure);
      process.exitCode = 1;
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
