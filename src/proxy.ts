import type { Request, Response } from 'express';
import type { ProxyConfig } from './config.js';
import {
  SessionManager,
  stripTeePrefix,
  type UpstreamVerification,
  type UpstreamSessionOutcome,
} from './session-manager.js';
import { logger } from './logger.js';
import { debugDump } from './debug-dump.js';
import { mergeSystemMessages } from './messages.js';
import { buildJournal, JournalParser, usesJournal } from './journal.js';
import {
  buildToolSystemPrompt,
  renderToolMessages,
  ToolCallStreamParser,
  type ToolCall,
  type ToolChatMessage,
  type ToolChoice,
  type ToolDefinition,
} from 'venice-e2ee';

interface ChatCompletionRequest {
  model: string;
  messages: ToolChatMessage[];
  stream?: boolean;
  tools?: ToolDefinition[];
  tool_choice?: ToolChoice;
  parallel_tool_calls?: boolean;
  venice_parameters?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Whether a failed session is worth one more attempt.
 *
 * The retry exists for stale or half-built sessions, where a fresh handshake
 * genuinely fixes things. GPU attestation failures are not that: a verdict of
 * "debug mode" or a nonce mismatch repeats exactly, and when the failure is
 * NVIDIA being unreachable, retrying doubles the traffic aimed at a service
 * already in trouble. The word "attestation" appears in both kinds of message,
 * so the GPU case has to be excluded deliberately.
 */
function isRetriableSessionFailure(message: string): boolean {
  if (/GPU attestation|NVIDIA|NRAS/i.test(message)) return false;
  return message.includes('attestation') || message.includes('TEE');
}

/** Models whose upstream posture has been described once already. */
const reportedUpstreamModels = new Set<string>();

/** Attested sessions already reported, so one channel is described once. */
const reportedUpstreamSessions = new Set<string>();

/**
 * Report what the gateway found when it checked the machine it forwarded to.
 *
 * This lives in the receipt's signed event log and nothing was reading it, so a
 * gateway that failed to verify its upstream and forwarded anyway looked
 * identical to one that verified successfully. A failure is logged on every
 * completion, because it means your prompt went somewhere unattested; the
 * healthy case is described once per model so it does not become noise.
 */
export function reportUpstreamVerification(
  modelId: string,
  requestId: string,
  upstream: UpstreamVerification | null
): void {
  if (!upstream) {
    if (!reportedUpstreamModels.has(modelId)) {
      reportedUpstreamModels.add(modelId);
      logger.warn(
        `Receipt for ${modelId} records no upstream verification. The gateway did not report ` +
        `checking the machine it forwarded your prompt to.`
      );
    }
    return;
  }

  const where = upstream.origin ? ` to ${upstream.origin}` : '';

  if (upstream.result !== 'verified') {
    logger.error(
      `Gateway did NOT verify the upstream${where} for ${requestId} (${modelId}): ` +
      `result=${upstream.result}${upstream.reason ? `, ${upstream.reason}` : ''}. ` +
      (upstream.required
        ? 'The request should have been refused before forwarding.'
        : 'It forwarded your prompt anyway, because verification is not enforced on this route.')
    );
    return;
  }

  // A refuted claim is a finding about this completion, so it is said every
  // time, like a failed verification. It cannot block anything: the receipt
  // that carries it arrives with the reply.
  if (upstream.refutedClaims.length) {
    logger.error(
      `Gateway REFUTES ${upstream.refutedClaims.join(', ')} for the upstream${where} of ${requestId} ` +
      `(${modelId}). ` +
      (upstream.refutedClaims.some((c) => c === 'no_unattested_accelerators' || c === 'gpu_attested')
        ? 'An accelerator that sees your plaintext is known to be outside a verified attestation. '
        : '') +
      'The reply was already produced; stop using this model if that matters to you.'
    );
  }

  if (reportedUpstreamModels.has(modelId)) return;
  reportedUpstreamModels.add(modelId);

  const unknown = upstream.unknownClaims.length
    ? ` Not established: ${upstream.unknownClaims.join(', ')}.`
    : '';
  logger.info(
    `Gateway verified the upstream${where} for ${modelId} ` +
    `(${upstream.verifierId ?? 'unnamed verifier'}, ` +
    `${upstream.required ? 'enforced' : 'not enforced, a failure would not have blocked the request'}).` +
    unknown
  );
}

/** Models already warned about, so a long agent session says this once. */
const warnedE2EEToolModels = new Set<string>();
const reportedReceiptlessModels = new Set<string>();

/**
 * Note that a model's gateway does not issue receipts.
 *
 * `e2ee-deepseek-v4-1-flash-1017` is the live example: it attests as Intel TDX and
 * serves E2EE traffic normally, but its attestation is the pre-ACI shape with no
 * `workload_id`, no keyset and nothing to check a receipt against. Nothing is
 * wrong with the request, so this is info rather than a warning, and once per
 * model rather than once per completion.
 */
const warnedBodyBindingModels = new Set<string>();

/**
 * Say once that a receipt's body binding cannot be checked from here.
 *
 * This is the part of a receipt that would prove the bytes in hand are the ones
 * the enclave produced, and it is the part this proxy cannot reach: Venice
 * re-serializes between here and the ACI gateway, so the hashes never line up.
 * Worth stating plainly rather than burying, because it bounds what a verified
 * receipt actually tells you.
 */
function warnBodyBindingUnavailable(modelId: string): void {
  if (warnedBodyBindingModels.has(modelId)) return;
  warnedBodyBindingModels.add(modelId);
  logger.warn(
    `Receipt body binding cannot be verified for ${modelId}: Venice re-serializes between this ` +
      `proxy and the enclave that issues the receipt, so request/response hashes never match. ` +
      `Receipts still prove the enclave signed a receipt for this completion id — not that the ` +
      `bytes you received are the ones it produced.`
  );
}

function warnReceiptsUnavailable(modelId: string, reason: string, unverified: boolean): void {
  // Keyed by both: a model that moves from one kind to the other is reported again.
  const key = `${modelId} ${unverified}`;
  if (reportedReceiptlessModels.has(key)) return;
  reportedReceiptlessModels.add(key);
  if (unverified) {
    logger.warn(
      `Receipts are NOT being verified for ${modelId}: ${reason}. ` +
        `Attestation and encryption are unaffected.`
    );
    return;
  }
  logger.info(`Receipts unavailable for ${modelId}: ${reason}. Completions are unaffected.`);
}

/**
 * Warn that function calling over E2EE is best-effort.
 *
 * Venice's E2EE gateway drops the `tools` parameter, so the schemas have to ride
 * inside the prompt and the model's tool calls have to be parsed back out of
 * prose. GLM does not reliably emit the format the prompt asks for: across
 * captured sessions it produced a different malformed syntax almost every run,
 * and roughly a quarter of its tool calls could not be recovered without
 * guessing at where one argument ended and the next began.
 *
 * Guessing was tried and removed. It turned lost calls into plausible-looking
 * wrong ones, which is the worse failure — a `grep` with a truncated pattern
 * looks like it worked. So the parser now handles the well-formed shapes and a
 * few mechanical repairs, and anything past that surfaces as text.
 *
 * The `tee-` prefix has none of this: the request stays inside an attested
 * enclave and Venice's own function calling handles the tool schemas natively.
 * Prompts are not end-to-end encrypted on that path — it is a real trade, not a
 * strict upgrade — but for agent workloads it is the one that works.
 */
function warnAboutE2EEToolCalling(modelId: string): void {
  if (warnedE2EEToolModels.has(modelId)) return;
  warnedE2EEToolModels.add(modelId);
  logger.warn(
    `Function calling over E2EE is best-effort: ${modelId} is prompted to emit tool calls as text, ` +
      `and malformed ones surface as content instead of a call. For agent use prefer ` +
      `tee-${modelId}, which keeps the attested enclave and uses Venice's native function calling ` +
      `(prompts are not E2EE on that path).`
  );
}

function createParser(tools: ToolDefinition[], journalMark?: string): ToolCallStreamParser {
  return journalMark ? new JournalParser(tools, journalMark) : new ToolCallStreamParser({ tools });
}

/**
 * Core proxy handler for chat completions and the model catalog.
 *
 * Routes:
 * - TEE-only models (tee-*): verify attestation, forward plaintext with the
 *   prefix stripped, leave function calling to Venice
 * - E2EE models (e2ee-*): encrypt messages, forward to Venice, decrypt response
 * - Everything else: transparently forward with Authorization header
 * - GET /v1/models and /models: forward Venice's catalog; see handleModels()
 */
export class ProxyHandler {
  private sessionManager: SessionManager;
  private config: ProxyConfig;

  constructor(config: ProxyConfig, sessionManager: SessionManager) {
    this.config = config;
    this.sessionManager = sessionManager;
  }

  /**
   * Handle a chat completions request.
   */
  async handleChatCompletions(req: Request, res: Response): Promise<void> {
    const body = req.body as ChatCompletionRequest;

    if (!body.model) {
      res.status(400).json({ error: { message: 'model is required', type: 'invalid_request_error' } });
      return;
    }

    if (!body.messages || !Array.isArray(body.messages)) {
      res.status(400).json({ error: { message: 'messages array is required', type: 'invalid_request_error' } });
      return;
    }

    if (this.sessionManager.isTeeOnly(body.model)) {
      if (!stripTeePrefix(body.model)) {
        res.status(400).json({
          error: { message: 'model is required after the tee- prefix', type: 'invalid_request_error' },
        });
        return;
      }
      await this.handleTeeOnlyRequest(body, res);
    } else if (this.sessionManager.isE2EE(body.model)) {
      await this.handleE2EERequest(body, res);
    } else {
      await this.handlePassthroughRequest(body, req, res);
    }
  }

  /**
   * TEE-only path: verify the enclave, then forward the request in plaintext.
   *
   * Venice runs the model inside an attested Intel TDX enclave either way; the
   * difference from the E2EE path is who else can read the prompt. Here Venice's
   * proxy can, which is the price of keeping the features E2EE turns off —
   * function calling among them. So no `tools` rewriting happens on this path:
   * schemas go over the wire as-is and Venice returns native `tool_calls`.
   *
   * Attestation still runs, and still fails the request if it does not check out.
   */
  private async handleTeeOnlyRequest(
    body: ChatCompletionRequest,
    res: Response,
    retried = false
  ): Promise<void> {
    const clientModel = body.model;
    const upstreamModel = stripTeePrefix(clientModel);

    try {
      const { verified } = await this.sessionManager.getAttestation(upstreamModel);
      logger.info(
        `TEE-only ${upstreamModel} | attestation: ${verified ? 'verified' : 'skipped'}` +
        (retried ? ' (succeeded on retry)' : '')
      );
      if (!verified) {
        logger.warn(
          `Attestation verification is disabled, so ${clientModel} gives you nothing over a plain ` +
          `passthrough request. Set verify_attestation: true to make the tee- prefix mean something.`
        );
      }

      const veniceBody: Record<string, unknown> = {
        ...body,
        model: upstreamModel,
        venice_parameters: {
          ...(body.venice_parameters || {}),
          // Pin the mode rather than inferring it from the absence of E2EE
          // headers, so a stray header can never silently switch encryption on
          // and take function calling down with it.
          enable_e2ee: false,
        },
      };

      const veniceUrl = `${this.config.venice_base_url}/api/v1/chat/completions`;
      logger.debug(`Forwarding plaintext TEE request to ${veniceUrl}`);

      const veniceRequestBody = JSON.stringify(veniceBody);

      const veniceRes = await fetch(veniceUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.config.venice_api_key}`,
        },
        body: veniceRequestBody,
      });

      res.status(veniceRes.status);
      const contentType = veniceRes.headers.get('content-type');
      if (contentType) res.setHeader('Content-Type', contentType);

      if (!veniceRes.ok || !veniceRes.body) {
        const errorText = await veniceRes.text();
        if (!veniceRes.ok) logger.error(`Venice API error (${veniceRes.status}): ${errorText}`);
        res.send(errorText);
        return;
      }

      // Responses name the upstream model. Echo back the prefixed ID the client
      // asked for instead: agent frameworks that feed `response.model` into the
      // next request would otherwise drop to the E2EE path on turn two and lose
      // their tools.
      if (body.stream === true) {
        const wire = { raw: '' };
        const upstreamId = await this.streamTeeOnlyResponse(
          veniceRes, res, upstreamModel, clientModel, wire
        );
        this.verifyReceiptInBackground(upstreamModel, upstreamId, veniceRequestBody, wire.raw);
      } else {
        const text = await veniceRes.text();
        res.send(rewriteModelField(text, upstreamModel, clientModel));
        this.verifyReceiptInBackground(upstreamModel, completionId(text), veniceRequestBody, text);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);

      if (!retried && isRetriableSessionFailure(message)) {
        logger.warn(`Attestation failed for ${upstreamModel}, retrying once: ${message}`);
        this.sessionManager.invalidateSession(upstreamModel);
        await this.handleTeeOnlyRequest(body, res, true);
        return;
      }

      logger.error(`TEE-only request failed: ${message}`);
      if (!res.headersSent) {
        res.status(502).json({ error: { message: `TEE proxy error: ${message}`, type: 'proxy_error' } });
      }
    }
  }

  /**
   * Fetch and verify the receipt for a completion, after the fact.
   *
   * Deliberately not awaited by the request path: the receipt is audit evidence,
   * and blocking every completion on two extra round trips to prove what already
   * happened is a bad trade. Failures are logged, never surfaced to the client.
   */
  private verifyReceiptInBackground(
    upstreamModel: string,
    requestId: string | null,
    requestBody: string,
    responseBody: string
  ): void {
    if (!this.config.verify_receipts || !requestId) return;

    this.sessionManager
      .verifyReceipt(upstreamModel, requestId, {
        requestBody,
        responseBody,
        responseHashField: 'wire_hash',
      })
      .then(async (outcome) => {
        if (outcome.status === 'unavailable') {
          // Not a failure. Said once per model: at info when the gateway predates
          // receipts, as a warning when it issues receipts this proxy cannot check.
          warnReceiptsUnavailable(upstreamModel, outcome.reason, outcome.unverified);
          return;
        }

        if (outcome.status === 'anchor-unproven') {
          // Not downgraded to pinning: if an attacker can stop you proving the
          // anchor, quietly accepting a weaker one is the outcome they wanted.
          logger.error(
            `Receipt anchor could not be proven for ${upstreamModel}: ${outcome.reason}. ` +
              `Receipts are not being verified. Clear aci_attestation_url to fall back to ` +
              `trust-on-first-use pinning, accepting that it proves nothing about the first use.`
          );
          return;
        }

        if (outcome.status === 'anchor-conflict') {
          logger.error(
            `Receipt anchor CHANGED for ${upstreamModel} — ${outcome.reason}. ` +
              `The workload serving this model is not the one pinned. Investigate before trusting ` +
              `these completions; if the change is expected, remove the entry from ` +
              `${this.config.receipt_anchor_store}.`
          );
          debugDump('receipt', { model: upstreamModel, request_id: requestId, ...outcome });
          return;
        }

        const { result, anchorSource, bodyBindingOk } = outcome;
        const failed = result.checks.filter((check) => !check.ok);
        const otherFailures = failed.filter(
          (c) => c.name !== 'request_body_hash_matches' && c.name !== 'response_body_hash_matches'
        );
        // A first-seen anchor was recorded from this very exchange, so its four
        // anchor checks compare Venice against itself. The signature and body
        // hashes are still meaningful; the anchor is not, and saying "verified"
        // without that caveat would overstate it.
        const anchorNote =
          anchorSource === 'quote-bound'
            ? ' (anchor proven from the attested quote)'
            : anchorSource === 'first-seen'
              ? ' (anchor recorded on this request — pinned, not yet corroborated)'
              : anchorSource === 'config'
                ? ' (anchor from config)'
                : '';

        // Everything a caller behind Venice can reproduce. The two body hashes
        // are excluded because they never reproduce from here, so requiring them
        // would make every receipt look unauthentic.
        const authentic = otherFailures.length === 0;

        if (result.verified) {
          logger.info(`Receipt verified for ${requestId} (${upstreamModel})${anchorNote}`);
        } else if (!bodyBindingOk && otherFailures.length === 0) {
          // Everything reproducible from here passed. The body hashes cannot be
          // reproduced behind Venice's API at all, so reporting this as a failed
          // verification would cry wolf on every single completion.
          warnBodyBindingUnavailable(upstreamModel);
          logger.info(
            `Receipt authentic for ${requestId} (${upstreamModel})${anchorNote}: signature, ` +
              `keyset and chat id check out. Body binding not reproducible from here.`
          );
        } else {
          logger.warn(
            `Receipt NOT verified for ${requestId} (${upstreamModel})${anchorNote}: ` +
            otherFailures.map((c) => `${c.name}${c.detail ? ` — ${c.detail}` : ''}`).join('; ')
          );
        }

        // Deliberately after the checks above. The gateway's verdict on its own
        // upstream lives in the receipt's event log, so it is only worth as much
        // as the signature over that log. Reporting it before checking the
        // signature would present attacker-supplied text as a verified finding.
        if (authentic) {
          reportUpstreamVerification(upstreamModel, requestId, outcome.upstream);
          if (this.config.verify_upstream_sessions && outcome.upstream) {
            await this.reportUpstreamSession(upstreamModel, requestId, outcome.upstream);
          }
        } else {
          logger.warn(
            `Not reporting the upstream verdict for ${requestId} (${upstreamModel}): the receipt ` +
            `carrying it did not verify, so its event log is not authenticated.`
          );
        }

        debugDump('receipt', {
          model: upstreamModel,
          request_id: requestId,
          anchor_source: anchorSource,
          ...result,
        });
      })
      .catch((err: unknown) => {
        logger.warn(
          `Receipt check failed for ${requestId}: ${err instanceof Error ? err.message : String(err)}`
        );
      });
  }

  /**
   * Recheck the gateway's verdict against the evidence behind it, and say what
   * came back.
   *
   * `reportUpstreamVerification` above repeats what the gateway asserted. This
   * fetches the attested session the receipt committed to and verifies the
   * upstream's own TDX quote here, which is a different and stronger statement:
   * not "the gateway says it checked", but "the second hop's quote checks out
   * against Intel's roots from this machine".
   *
   * A failure is logged on every completion — it means the evidence behind your
   * prompt's second hop does not hold up. Success is said once per attested
   * channel, since one channel serves many completions.
   */
  private async reportUpstreamSession(
    modelId: string,
    requestId: string,
    upstream: UpstreamVerification
  ): Promise<void> {
    let outcome: UpstreamSessionOutcome;
    try {
      outcome = await this.sessionManager.verifyUpstreamSession(upstream);
    } catch (err: unknown) {
      logger.warn(
        `Upstream session check failed for ${requestId} (${modelId}): ` +
        `${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    const sessionId = upstream.sessionId ?? 'unnamed';

    if (outcome.status === 'failed') {
      logger.error(
        `Upstream session ${sessionId} for ${requestId} (${modelId}) did NOT verify: ` +
        `${outcome.failures.join('; ')}. The gateway's verdict on the machine it forwarded ` +
        `your prompt to is not supported by the evidence it committed to.`
      );
      return;
    }

    if (outcome.status === 'unavailable') {
      if (reportedUpstreamSessions.has(sessionId)) return;
      reportedUpstreamSessions.add(sessionId);
      logger.info(
        `Upstream session ${sessionId} could not be rechecked: ${outcome.reason ?? 'no reason given'}. ` +
        `The gateway's own verdict stands unexamined.`
      );
      return;
    }

    if (reportedUpstreamSessions.has(sessionId)) return;
    reportedUpstreamSessions.add(sessionId);

    const unknown = outcome.unknownClaims.length
      ? ` Not established: ${outcome.unknownClaims.join(', ')}.`
      : '';
    logger.info(
      `Upstream session ${sessionId} verified here for ${modelId}: the second hop's own quote ` +
      `checks out (TCB ${outcome.upstreamTcb ?? 'unreported'}` +
      `${outcome.upstreamCommit ? `, source ${outcome.upstreamCommit}` : ''}) and the channel the ` +
      `gateway bound is a TLS key it attested.` + unknown +
      // Stated every time rather than buried: everything above is checkable, this
      // one thing is not, and a reader should not have to infer that.
      ` Freshness is not: the nonce behind that report is not published, so this ` +
      `cannot tell a current report from a captured one.`
    );
  }

  /**
   * Pipe Venice's SSE stream through, rewriting the model field per event.
   *
   * Line-oriented rather than event-oriented: anything that is not a `data:`
   * line carrying JSON is forwarded byte for byte, so unfamiliar SSE fields
   * survive the trip.
   */
  private async streamTeeOnlyResponse(
    veniceRes: globalThis.Response,
    res: Response,
    from: string,
    to: string,
    wire?: { raw: string }
  ): Promise<string | null> {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const reader = veniceRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let upstreamId: string | null = null;

    const forward = (line: string): void => {
      if (!upstreamId) upstreamId = completionId(line.startsWith('data: ') ? line.slice(6) : line);
      res.write(`${rewriteSseLine(line, from, to)}\n`);
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const text = decoder.decode(value, { stream: true });
        if (wire) wire.raw += text;
        buffer += text;
        const lines = buffer.split('\n');
        // Last element is an unterminated line; hold it until more bytes arrive.
        buffer = lines.pop()!;

        for (const line of lines) forward(line);
      }

      if (buffer) res.write(rewriteSseLine(buffer, from, to));
    } finally {
      reader.releaseLock();
    }

    res.end();
    return upstreamId;
  }

  /**
   * E2EE path: encrypt messages, forward to Venice, decrypt and stream/collect response.
   */
  private async handleE2EERequest(body: ChatCompletionRequest, res: Response, retried = false): Promise<void> {
    const modelId = body.model;
    // OpenAI semantics: `stream` defaults to false. Clients that aren't streaming
    // omit the field entirely, so defaulting to true here would hand them SSE text.
    const wantStream = body.stream === true;

    try {
      // 1. Get or create E2EE session
      logger.debug(`Getting E2EE session for ${modelId}`);
      const { session, instance } = await this.sessionManager.getSession(modelId);
      logger.info(
        `E2EE ${modelId} | attestation: ${session.attestation ? 'verified' : 'skipped'}` +
        (retried ? ' (succeeded on retry)' : '')
      );

      // 2. Move function calling into the encrypted channel — see the warning in
      //    warnAboutE2EEToolCalling for how well that actually works.
      //
      // Venice's E2EE gateway silently drops the `tools` parameter, so passing it
      // through would leave the model unaware of the tools while leaking their
      // schemas in plaintext. Instead the schemas and the tool-call history are
      // rendered into message content and encrypted with everything else, and the
      // model's `<tool_call>` blocks are parsed back out of the decrypted stream.
      const { tools, tool_choice, parallel_tool_calls, ...restBody } = body as ChatCompletionRequest;
      const toolPrompt = tools?.length ? buildToolSystemPrompt(tools, tool_choice ?? 'auto') : null;

      // Venice joins multiple system messages on the ciphertext and then rejects
      // the result, so they become one here, in plaintext. The tool schemas join
      // that same message, so models that only honour one system turn see them.
      const rendered = renderToolMessages(body.messages);
      const journal = tools?.length && usesJournal(modelId) ? buildJournal(body.messages, tools, tool_choice ?? 'auto') : null;
      const messages = journal?.messages ?? mergeSystemMessages(rendered, toolPrompt);
      if (!journal && messages.length < rendered.length) {
        logger.debug(`Merged ${rendered.length - messages.length + 1} system messages into one before encryption`);
      }
      if (toolPrompt) {
        logger.debug(`Injected ${tools!.length} tool schema(s) into the encrypted prompt`);
        warnAboutE2EEToolCalling(modelId);
      }

      debugDump('request', {
        model: modelId,
        stream: wantStream,
        tool_choice: tool_choice ?? null,
        tools: tools ?? null,
        messages,
      });

      // 3. Encrypt every message (the TEE rejects any plaintext content)
      const { encryptedMessages, headers: e2eeHeaders, veniceParameters } = await instance.encrypt(messages, session);

      // 4. Build Venice request
      const veniceBody: Record<string, unknown> = {
        ...restBody,
        messages: encryptedMessages,
        stream: true, // always stream from Venice (we decrypt chunks)
        venice_parameters: {
          ...(body.venice_parameters || {}),
          ...veniceParameters,
        },
      };

      const veniceUrl = `${this.config.venice_base_url}/api/v1/chat/completions`;
      logger.debug(`Forwarding encrypted request to ${veniceUrl}`);

      // Serialized once: the receipt hashes the bytes that were sent, so
      // re-stringifying later risks hashing a different key order.
      const veniceRequestBody = JSON.stringify(veniceBody);

      const veniceRes = await fetch(veniceUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.config.venice_api_key}`,
          ...e2eeHeaders,
        },
        body: veniceRequestBody,
      });

      if (!veniceRes.ok) {
        const errorText = await veniceRes.text();
        logger.error(`Venice API error (${veniceRes.status}): ${errorText}`);
        res.status(veniceRes.status).type('application/json').send(errorText);
        return;
      }

      if (!veniceRes.body) {
        res.status(502).json({ error: { message: 'No response body from Venice', type: 'proxy_error' } });
        return;
      }

      // 5. Decrypt and forward response. The parser gets the schemas too: they
      // let it coerce arguments and recognise a call the model emitted without
      // the surrounding tags.
      const parserTools = toolPrompt ? tools ?? null : null;
      if (wantStream) {
        await this.streamE2EEResponse(veniceRes, session, res, parserTools, veniceRequestBody, journal?.mark);
      } else {
        await this.collectE2EEResponse(veniceRes, session, res, parserTools, veniceRequestBody, journal?.mark);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);

      // Once a stream has started the 200 is already on the wire, so neither a
      // retry nor a 502 is possible. End it with an error event and no [DONE], so
      // the client sees a failure rather than a short answer.
      if (res.headersSent) {
        logger.error(`E2EE stream failed after it started: ${message}`);
        if (!res.writableEnded) {
          res.end(`data: ${JSON.stringify({ error: { message: `E2EE proxy error: ${message}`, type: 'proxy_error' } })}\n\n`);
        }
        return;
      }

      // Auto-retry once on stale session
      if (!retried && message.includes('session may be stale')) {
        logger.warn(`Stale session detected for ${modelId}, retrying with fresh session`);
        this.sessionManager.invalidateSession(modelId);
        await this.handleE2EERequest(body, res, true);
        return;
      }

      // Retry on attestation/session creation failures
      if (!retried && isRetriableSessionFailure(message)) {
        logger.warn(`Session creation failed for ${modelId}, retrying once: ${message}`);
        this.sessionManager.invalidateSession(modelId);
        await this.handleE2EERequest(body, res, true);
        return;
      }

      logger.error(`E2EE request failed: ${message}`);
      res.status(502).json({ error: { message: `E2EE proxy error: ${message}`, type: 'proxy_error' } });
    }
  }

  /**
   * Iterate Venice's SSE events, yielding each parsed JSON payload.
   *
   * `wire` collects the upstream bytes verbatim when supplied. A receipt's
   * `response.returned` hash covers what the gateway emitted, not what this proxy
   * forwards — the model field is rewritten and the events are re-framed on the
   * way out — so the only bytes worth hashing are the ones captured here.
   */
  private async *iterateVeniceEvents(
    veniceRes: globalThis.Response,
    wire?: { raw: string }
  ): AsyncGenerator<any> {
    const reader = veniceRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const text = decoder.decode(value, { stream: true });
        if (wire) wire.raw += text;
        buffer += text;
        const lines = buffer.split('\n');
        buffer = lines.pop()!;

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6).trim();
          if (data === '[DONE]') return;
          // An event that does not parse may have carried ciphertext, so skipping
          // it could lose part of the answer without anything noticing.
          let event: unknown;
          try {
            event = JSON.parse(data);
          } catch {
            throw new Error('Venice sent a malformed stream event');
          }
          yield event;
        }
      }

      // [DONE] may arrive without a trailing newline. Without it at all, the
      // stream was cut short and what was collected is not the full response.
      if (buffer.trim() === 'data: [DONE]') return;
      throw new Error('Venice stream ended without [DONE]; the response is truncated');
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * Decrypt one hex field from a delta, mapping stale-session failures onto the
   * retry path in handleE2EERequest.
   *
   * Every failure is fatal. A chunk that does not decrypt is missing from the
   * answer, so dropping it would hand the client an incomplete response as if
   * it were whole.
   */
  private async decryptField(privateKey: Uint8Array, value: string): Promise<string> {
    try {
      return await decryptSingleChunk(privateKey, value);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      // A failed AES-GCM tag check is a DOMException named OperationError; its
      // message does not say so.
      if ((e as { name?: unknown })?.name === 'OperationError' || msg.includes('session may be stale')) {
        throw new Error('E2EE decryption failed — session may be stale. Clear the session and retry.');
      }
      throw new Error(`E2EE decryption failed: ${msg}`);
    }
  }

  /**
   * Stream decrypted E2EE response as standard OpenAI SSE events.
   *
   * When tools were requested, assistant content is routed through a parser that
   * splits `<tool_call>` blocks out of the prose and re-emits them as OpenAI
   * `delta.tool_calls`, so clients see ordinary function calling.
   */
  private async streamE2EEResponse(
    veniceRes: globalThis.Response,
    session: { privateKey: Uint8Array; modelId: string },
    res: Response,
    parseTools: ToolDefinition[] | null,
    requestBody: string,
    journalMark?: string
  ): Promise<void> {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const responseId = `chatcmpl-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    const parser = parseTools ? createParser(parseTools, journalMark) : null;
    let toolCallIndex = 0;
    let finishReason: string | null = null;
    let usage: unknown = null;
    // Raw decrypted assistant text, captured before the tool parser touches it.
    const rawParts: string[] = [];
    const rawReasoning: string[] = [];
    // Venice's own completion id, which is what the receipt endpoint keys on —
    // the id we emit downstream is generated here and means nothing upstream.
    let upstreamId: string | null = null;
    const wire = { raw: '' };

    const emit = (delta: Record<string, unknown>, reason: string | null = null): void => {
      res.write(`data: ${JSON.stringify({
        id: responseId,
        object: 'chat.completion.chunk',
        created,
        model: session.modelId,
        choices: [{ index: 0, delta, finish_reason: reason }],
      })}\n\n`);
    };

    const emitToolCalls = (calls: ToolCall[]): void => {
      for (const call of calls) {
        emit({ tool_calls: [{ index: toolCallIndex++, ...call }] });
      }
    };

    for await (const event of this.iterateVeniceEvents(veniceRes, wire)) {
      if (event.usage) usage = event.usage;
      if (!upstreamId && typeof event.id === 'string') upstreamId = event.id;

      const choice = event.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta;
      if (!delta) continue;

      if (delta.role) emit({ role: delta.role });

      // Reasoning arrives encrypted too — decrypt rather than forwarding hex.
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        const reasoning = await this.decryptField(session.privateKey, delta.reasoning_content);
        if (reasoning) {
          rawReasoning.push(reasoning);
          emit({ reasoning_content: reasoning });
        }
      }

      if (typeof delta.content === 'string' && delta.content) {
        const text = await this.decryptField(session.privateKey, delta.content);
        rawParts.push(text);

        if (parser) {
          const { content, toolCalls } = parser.push(text);
          if (content) emit({ content });
          emitToolCalls(toolCalls);
        } else if (text) {
          emit({ content: text });
        }
      }
    }

    if (parser) {
      const { content, toolCalls } = parser.flush();
      if (content) emit({ content });
      emitToolCalls(toolCalls);
      if (parser.sawToolCall) finishReason = 'tool_calls';
    }

    debugDump('response', {
      model: session.modelId,
      stream: true,
      raw: rawParts.join(''),
      reasoning: rawReasoning.join(''),
      chunk_count: rawParts.length,
      parsed_tool_calls: parser?.toolCalls ?? [],
      finish_reason: finishReason,
    });

    emit({}, finishReason || 'stop');

    if (usage) {
      res.write(`data: ${JSON.stringify({
        id: responseId,
        object: 'chat.completion.chunk',
        created,
        model: session.modelId,
        choices: [],
        usage,
      })}\n\n`);
    }

    res.write('data: [DONE]\n\n');
    res.end();

    this.verifyReceiptInBackground(session.modelId, upstreamId, requestBody, wire.raw);
  }

  /**
   * Collect all decrypted chunks into a single non-streaming response.
   */
  private async collectE2EEResponse(
    veniceRes: globalThis.Response,
    session: { privateKey: Uint8Array; modelId: string },
    res: Response,
    parseTools: ToolDefinition[] | null,
    requestBody: string,
    journalMark?: string
  ): Promise<void> {
    const contentParts: string[] = [];
    const reasoningParts: string[] = [];
    const wire = { raw: '' };
    let finishReason: string | null = null;
    let created = Math.floor(Date.now() / 1000);
    let usage: Record<string, unknown> | null = null;
    let upstreamId: string | null = null;

    for await (const event of this.iterateVeniceEvents(veniceRes, wire)) {
      if (event.created) created = event.created;
      if (event.usage) usage = event.usage;
      if (!upstreamId && typeof event.id === 'string') upstreamId = event.id;

      const choice = event.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta;
      if (!delta) continue;

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        const reasoning = await this.decryptField(session.privateKey, delta.reasoning_content);
        if (reasoning) reasoningParts.push(reasoning);
      }

      if (typeof delta.content === 'string' && delta.content) {
        const text = await this.decryptField(session.privateKey, delta.content);
        if (text) contentParts.push(text);
      }
    }

    const raw = contentParts.join('');
    let content = raw;
    let toolCalls: ToolCall[] = [];

    if (parseTools) {
      const parser = createParser(parseTools, journalMark);
      const pushed = parser.push(raw);
      const flushed = parser.flush();
      content = pushed.content + flushed.content;
      toolCalls = [...pushed.toolCalls, ...flushed.toolCalls];
      if (toolCalls.length > 0) finishReason = 'tool_calls';
    }

    this.verifyReceiptInBackground(session.modelId, upstreamId, requestBody, wire.raw);

    debugDump('response', {
      model: session.modelId,
      stream: false,
      raw,
      reasoning: reasoningParts.join(''),
      chunk_count: contentParts.length,
      parsed_tool_calls: toolCalls,
      finish_reason: finishReason,
    });

    const message: Record<string, unknown> = {
      role: 'assistant',
      // OpenAI sends content: null when the turn is purely tool calls.
      content: toolCalls.length > 0 && !content.trim() ? null : content,
    };
    if (reasoningParts.length > 0) message.reasoning_content = reasoningParts.join('');
    if (toolCalls.length > 0) message.tool_calls = toolCalls;

    res.json({
      id: `chatcmpl-${Date.now().toString(36)}`,
      object: 'chat.completion',
      created,
      model: session.modelId,
      choices: [{ index: 0, message, finish_reason: finishReason || 'stop' }],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  }

  /**
   * Passthrough path: forward non-E2EE requests to Venice transparently.
   */
  private async handlePassthroughRequest(body: ChatCompletionRequest, req: Request, res: Response): Promise<void> {
    const wantStream = body.stream === true;
    const veniceUrl = `${this.config.venice_base_url}/api/v1/chat/completions`;

    logger.info(`Passthrough ${body.model}`);

    try {
      // Forward all headers except host, and add authorization
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.config.venice_api_key}`,
      };

      // Preserve client headers that might be relevant
      if (req.headers['accept']) headers['Accept'] = req.headers['accept'] as string;

      const veniceRes = await fetch(veniceUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });

      // Forward status and content type
      res.status(veniceRes.status);

      const contentType = veniceRes.headers.get('content-type');
      if (contentType) res.setHeader('Content-Type', contentType);

      if (!veniceRes.body) {
        const text = await veniceRes.text();
        res.send(text);
        return;
      }

      if (wantStream) {
        // Stream response through
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        const reader = veniceRes.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);
          }
        } finally {
          reader.releaseLock();
        }
        res.end();
      } else {
        const text = await veniceRes.text();
        res.send(text);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Passthrough request failed: ${message}`);
      res.status(502).json({ error: { message: `Proxy error: ${message}`, type: 'proxy_error' } });
    }
  }

  /**
   * Passthrough for `GET /v1/models`: Venice's OpenAI-compatible model catalog.
   *
   * Forwarded rather than answered locally, because the proxy has no list of its
   * own and a hardcoded one would be wrong the next time Venice adds or retires a
   * model. The response is not rewritten either: the ids are Venice's own,
   * unprefixed ones, so a client that discovers a model here and sends it back
   * lands on the plaintext passthrough path above. That is the honest mapping —
   * E2EE is requested by the `e2ee-` prefix, and this endpoint cannot know
   * whether it is supported.
   *
   * Status and `content-type` are forwarded, and nothing else. In particular
   * `content-encoding` and `content-length` are not: `fetch` has already decoded
   * the body, so copying them makes the response unparseable at the client.
   */
  async handleModels(req: Request, res: Response): Promise<void> {
    const base = this.config.venice_base_url.replace(/\/$/, '');
    const queryIndex = req.originalUrl.indexOf('?');
    const query = queryIndex >= 0 ? req.originalUrl.slice(queryIndex) : '';
    const veniceUrl = `${base}/api/v1/models${query}`;

    try {
      const headers: Record<string, string> = {
        'Authorization': `Bearer ${this.config.venice_api_key}`,
      };
      if (req.headers.accept) headers['Accept'] = req.headers.accept as string;

      const veniceRes = await fetch(veniceUrl, { method: 'GET', headers });

      res.status(veniceRes.status);
      const contentType = veniceRes.headers.get('content-type');
      if (contentType) res.setHeader('Content-Type', contentType);

      const text = await veniceRes.text();
      res.send(text);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Models list request failed: ${message}`);
      if (!res.headersSent) {
        res.status(502).json({ error: { message: `Proxy error: ${message}`, type: 'proxy_error' } });
      }
    }
  }
}

/**
 * Swap a JSON payload's top-level `model` field, leaving anything else — including
 * payloads that are not JSON, or name a different model — exactly as it arrived.
 */
function rewriteModelField(payload: string, from: string, to: string): string {
  try {
    const parsed = JSON.parse(payload);
    if (parsed && typeof parsed === 'object' && (parsed as { model?: unknown }).model === from) {
      (parsed as { model: string }).model = to;
      return JSON.stringify(parsed);
    }
  } catch {
    // Not JSON — forward untouched.
  }
  return payload;
}

/** Venice's own completion id from a JSON payload, or null if there isn't one. */
function completionId(payload: string): string | null {
  try {
    const parsed = JSON.parse(payload);
    const id = (parsed as { id?: unknown })?.id;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

/** Apply {@link rewriteModelField} to one SSE line, passing through `[DONE]` and non-data lines. */
function rewriteSseLine(line: string, from: string, to: string): string {
  if (!line.startsWith('data: ')) return line;
  const data = line.slice(6);
  if (data.trim() === '[DONE]') return line;
  return `data: ${rewriteModelField(data, from, to)}`;
}

/**
 * Decrypt a single chunk using the low-level decryptChunk from venice-e2ee.
 * Imported dynamically to avoid circular dependency issues.
 */
async function decryptSingleChunk(privateKey: Uint8Array, hexString: string): Promise<string> {
  const { decryptChunk } = await import('venice-e2ee');
  return decryptChunk(privateKey, hexString);
}
