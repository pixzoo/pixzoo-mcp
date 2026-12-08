import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { QuoteError } from './catalog.js';
import { listModels, quoteComparison, submitComparison, getComparison } from './compare.js';
import { redactKey, redactDeep } from './redact.js';

const INSTRUCTIONS = 'Compare several pixzoo.ai image or video models on one prompt. '
  + 'Always call quote_comparison first and show the quote to the user; call submit_comparison only after the user explicitly approves it. '
  + 'submit_comparison: Calling it again with the same quoteId never resends a model; it only sends models that were not started yet. '
  + 'If submit_comparison times out, call get_comparison with the same id. '
  + 'If the outcome of a submission is unknown, do not generate that model again; check the task history at https://pixzoo.ai/activity/ai-tasks/. '
  + 'To generate with a single model, use generate_media on the pixzoo.ai remote MCP.';

const ERROR_STATUSES = new Set(['expired', 'not_sent']);

const GENERIC_ERROR = 'Unexpected error while handling the request. Check your task history at https://pixzoo.ai/activity/ai-tasks/ before retrying.';

const PROMPT_SHOWN = 200;

// V2 (MCP 2025-11-25): `elicitation: {}` (legacy) means form mode; otherwise form mode needs
// `elicitation.form`. A URL-only client is treated like a client without elicitation.
function supportsFormElicitation(caps) {
  const e = caps && caps.elicitation;
  if (!e || typeof e !== 'object') return false;
  if (Object.keys(e).length === 0) return true;
  return Boolean(e.form);
}

// U1: one elicitation request; true only for an explicit accept with confirm === true.
async function askToConfirm(server, summary, signal) {
  const prompt = summary.prompt.length > PROMPT_SHOWN ? `${summary.prompt.slice(0, PROMPT_SHOWN)}...` : summary.prompt;
  const lines = summary.items.map((i) => `- ${i.model}: about ${i.estimatedCredits} credit${i.estimatedCredits === 1 ? '' : 's'}`);
  const message = [
    `Spend pixzoo.ai credits on this ${summary.mediaType} comparison?`,
    `Prompt: ${prompt}`,
    ...lines,
    `Total: about ${summary.totalEstimatedCredits} credits.`,
  ].join('\n');
  const r = await server.server.elicitInput({
    message,
    requestedSchema: {
      type: 'object',
      properties: { confirm: { type: 'boolean', title: 'Spend the credits and submit', description: 'Confirm to submit these models.' } },
      required: ['confirm'],
    },
  }, signal ? { signal } : undefined);
  return Boolean(r) && r.action === 'accept' && Boolean(r.content) && r.content.confirm === true;
}

// Builds the MCP server around an explicit, fixed set of deps. Extra properties on `input`
// (test hooks included) are never copied: they must not be reachable through the server.
export function buildServer(input) {
  const deps = {
    fetch: input.fetch,
    postOnce: input.postOnce, // undefined in production: api.js then uses its https-only transport
    now: input.now,
    homeDir: input.homeDir,
    outDir: input.outDir,
    // K1: only the trimmed key is used anywhere (auth header, prompt check, URL checks, redaction).
    apiKey: typeof input.apiKey === 'string' ? (input.apiKey.trim() || undefined) : input.apiKey,
    baseUrl: input.baseUrl,
  };
  const reply = (result, isError = false) => ({
    content: [{
      type: 'text',
      text: redactKey(typeof result === 'string' ? result : JSON.stringify(result, null, 2), deps.apiKey),
    }],
    isError,
  });
  // QuoteError = every business refusal, returned as-is; anything else gets one generic sentence.
  // G6: tool calls in flight, so the process can wait for them before exiting.
  let inFlight = 0;
  let idleWaiters = [];
  const run = async (work) => {
    inFlight += 1;
    try {
      const result = await work();
      // W1: nothing sent (not_sent) is an error just like an expired quote.
      return reply(result, Boolean(result) && ERROR_STATUSES.has(result.status));
    } catch (e) {
      if (e instanceof QuoteError) return reply(String(e.message), true);
      return reply(GENERIC_ERROR, true);
    } finally {
      inFlight -= 1;
      if (inFlight === 0) {
        const waiters = idleWaiters;
        idleWaiters = [];
        for (const w of waiters) w();
      }
    }
  };

  const server = new McpServer({ name: 'pixzoo-mcp', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  server.registerTool('list_models', {
    title: 'List comparable models',
    description: 'List the pixzoo.ai image and video models that can be compared from a text prompt, with their supported options and pricing. Free; spends no credits.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, () => run(() => listModels(deps)));

  server.registerTool('quote_comparison', {
    title: 'Quote a model comparison',
    description: 'Get a price quote for comparing 2 to 4 models on one prompt. Spends no credits and submits nothing. '
      + 'Defaults: for images nano-banana-2, gpt-image-2, seedream-5.0, z-image-turbo (about 6 credits); '
      + 'for videos seedance-2.0-mini, grok-imagine-video, wan3.0-video, 5 seconds (about 36 credits); '
      + "each model's lowest or default resolution, shown per item as effectiveResolution. "
      + 'Show the quote to the user before calling submit_comparison.',
    inputSchema: {
      prompt: z.string().describe('The text prompt to generate with every model.'),
      mediaType: z.enum(['image', 'video']).optional().describe('image (default) or video.'),
      models: z.array(z.string()).min(2).max(4).optional().describe('2 to 4 distinct model ids; see list_models. Omit for the default set.'),
      aspectRatio: z.string().optional().describe('Aspect ratio such as 1:1 or 16:9, if every model supports it.'),
      resolution: z.string().optional().describe('Resolution such as 1K or 480p, if every model supports it.'),
      duration: z.number().int().positive().optional().describe('Video length in seconds.'),
    },
    // Q2: saves the quote (with the prompt) to disk, so not read-only; nothing is removed.
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (args) => run(() => quoteComparison(args, deps)));

  server.registerTool('submit_comparison', {
    title: 'Submit a quoted comparison',
    description: 'Spends credits. Only call it after the user has seen and approved the quote. '
      + 'Uses the user\'s pixzoo.ai credits; if the client supports it, the user is asked to confirm before anything is sent. '
      + 'Takes the quoteId from quote_comparison and sends one generation per model. '
      + 'Calling it again with the same quoteId never resends a model; it only sends models that were not started yet. '
      + 'If submit_comparison times out, call get_comparison with the same id.',
    inputSchema: z.strictObject({ quoteId: z.string().describe('The quoteId returned by quote_comparison.') }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    // L1: the SDK's cancellation signal stops sending further models (never a POST in flight).
  }, ({ quoteId }, extra) => {
    const signal = extra && extra.signal;
    // U1: clients without elicitation are NOT refused. Most MCP clients do not support it, and
    // refusing would make the tool unusable for them; their own tool-approval prompt (helped by
    // destructiveHint: true above) is the gate there, after the user has seen the quote.
    const canAsk = supportsFormElicitation(server.server.getClientCapabilities());
    const confirm = canAsk ? (summary) => askToConfirm(server, summary, signal) : undefined;
    return run(() => submitComparison({ quoteId }, deps, { signal, confirm }));
  });

  server.registerTool('get_comparison', {
    title: 'Get comparison results',
    description: 'Check a submitted comparison, download finished results to ~/pixzoo-comparisons/<batch id>/ and build a local index.html page. '
      + 'Spends no credits and never submits anything; call it again later while some models are still running.',
    inputSchema: { batchId: z.string().describe('The batchId returned by submit_comparison (same as the quoteId).') },
    // G7: writes local files (downloads, the page, seals of expired models), never anything remote.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ batchId }) => run(() => getComparison({ batchId }, deps)));

  // K2: every outgoing JSON-RPC message passes redaction at the transport exit, including errors the
  // SDK builds itself (protocol and argument validation) that never go through reply().
  const connect = server.connect.bind(server);
  server.connect = (transport) => {
    const send = transport.send.bind(transport);
    transport.send = (message, options) => send(redactDeep(message, deps.apiKey), options);
    return connect(transport);
  };

  server.inFlight = () => inFlight;
  server.whenIdle = () => (inFlight === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve)));

  return server;
}
