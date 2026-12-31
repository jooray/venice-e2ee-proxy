# venice-e2ee-proxy

A local proxy that encrypts [OpenAI-compatible](https://platform.openai.com/docs/api-reference/chat) API requests using [Venice AI's](https://venice.ai) end-to-end encryption protocol.

<!-- jooray-links:start -->
### More from me

**Related projects**

- [venice-frontend](https://github.com/jooray/venice-frontend): alternative Venice.ai front-end for image, video and chat
- [venice-image](https://github.com/jooray/venice-image): generate images with the Venice API from the command line
- [video-summarizer](https://github.com/jooray/video-summarizer): summarize video transcripts with the Venice API
- [hermes-venice-model-switcher](https://github.com/jooray/hermes-venice-model-switcher): DIEM-aware model switcher for Hermes Agent on Venice
- [hermes-firewall](https://github.com/jooray/hermes-firewall): prompt-injection gate for Hermes Agent

**Full project showcase:** [Venice E2EE Proxy in my project showcase](https://juraj.bednar.io/showcase/#AI-08), or [all my projects](https://juraj.bednar.io/showcase/).

I write about building things on [my blog](https://juraj.bednar.io/en/blog-en/). I also wrote a cypherpunk novel, [Tamers of Entropy](https://tamersofentropy.net/), and there is a [trailer](https://tamersofentropy.net/#trailer).
<!-- jooray-links:end -->

Prompts are encrypted on your machine and decrypted inside an attested Intel TDX enclave, so Venice's infrastructure cannot read them by just passing them along. It is not protected against Venice actively tampering, though. The protocol Venice exposes does not bind the reply key to you, so Venice's API can read replies and inject its own messages without breaking attestation: see [the reply key is not bound to you](#the-reply-key-is-not-bound-to-you). What the enclave then does with your prompt is also worth understanding before you rely on it: see [what is actually attested](#what-is-actually-attested).

## How it works

```
Your app / curl                venice-e2ee-proxy               Venice API (TEE)
      |                              |                              |
      |  POST /v1/chat/completions   |                              |
      |  (plaintext, OpenAI format)  |                              |
      |----------------------------->|                              |
      |                              |  1. ECDH key exchange        |
      |                              |  2. Verify TEE attestation   |
      |                              |  3. Encrypt messages         |
      |                              |  POST /api/v1/chat/completions
      |                              |  (encrypted + E2EE headers)  |
      |                              |----------------------------->|
      |                              |                              |
      |                              |  SSE stream (encrypted)      |
      |                              |<-----------------------------|
      |                              |  4. Decrypt each chunk       |
      |  SSE stream (plaintext)      |                              |
      |<-----------------------------|                              |
```

The proxy handles:

- ECDH key exchange (secp256k1) with the TEE, AES-256-GCM message encryption
- TEE attestation: TDX quote parsing, nonce binding, signing key binding
- Full DCAP verification against Intel's root, and [GPU attestation](#gpu-attestation) against NVIDIA's
- Per-chunk decryption of streaming responses, each chunk under a fresh server ephemeral key
- [Function calling](#function-calling) over E2EE with schemas and arguments kept encrypted
- [TEE-only mode](#tee-only-models) via a `tee-` prefix: attested enclave, plaintext prompts, native function calling
- `reasoning_content` decryption for reasoning models
- Session caching (30 minute default) shared safely across concurrent requests

## Quick start

```bash
git clone --recurse-submodules https://github.com/jooray/venice-e2ee-proxy.git
cd venice-e2ee-proxy
npm install

cp .env.example .env      # then set VENICE_API_KEY
npm run dev
```

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model": "e2ee-glm-5-3-flash", "messages": [{"role": "user", "content": "Hello!"}]}'
```

Node.js 20+ and a [Venice AI](https://venice.ai) API key are required. If you cloned without `--recurse-submodules`, run `git submodule update --init --recursive` first. For production, `npm run build && npm start`.

## Running with Docker

You need [Docker](https://docs.docker.com/get-docker/) with Compose v2 (`docker compose`).

```bash
cp .env.example .env      # then set VENICE_API_KEY
docker compose up -d --build
curl http://127.0.0.1:3000/health
```

The image is built by cloning the repository at `VENICE_PROXY_REF` **inside the builder**, not by copying this checkout. That is what makes the `venice-e2ee` submodule work without the caller initialising it, and it means uncommitted local changes are never in the image: push and point the ref at the commit to test a change.

`VENICE_PROXY_REF` is a full commit SHA, set uncommented in `.env.example`, so the same checkout builds the same image. Set it to a branch or tag to move it, and run `scripts/update-venice-proxy-ref.sh [branch]` to write the current tip of `main` into the Dockerfile, `docker-compose.yml` and `.env.example` together. Tracking `main` needs `docker compose build --no-cache`: the clone layer is cached against the unchanged build argument, so `--build` alone keeps whatever tip was fetched first. `VENICE_PROXY_REPO` points the build at a fork.

The container listens on `0.0.0.0:3000` and Compose publishes it on `127.0.0.1` only, since the proxy holds an API key and authenticates nothing. It runs as the unprivileged `node` user with a read-only root filesystem, `/tmp` as tmpfs, all capabilities dropped and `no-new-privileges`. Receipt anchors (`VERIFY_RECEIPTS=true`) are written to `/data`, a named volume, because `/app` is not writable by that user.

```bash
docker compose down       # stop; the anchor volume is kept
docker compose down -v    # also delete the anchor volume
```

## Configuration

Settings come from `config.yaml` (optional), overridden by environment variables. `.env` loads automatically.

```bash
cp config.example.yaml config.yaml
cp .env.example .env
```

| Variable | Default | Description |
|---|---|---|
| `VENICE_API_KEY` | (required) | Your Venice AI API key |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `127.0.0.1` | Host to bind to |
| `VENICE_BASE_URL` | `https://api.venice.ai` | Venice API base URL |
| `VERIFY_ATTESTATION` | `true` | Verify TEE attestation |
| `ENABLE_DCAP` | `true` | Full DCAP quote verification |
| `DCAP_PCCS_URL` | Phala PCCS | Where DCAP collateral comes from ([details](#dcap-collateral)) |
| `VERIFY_GPU_ATTESTATION` | `true` | Check GPU evidence with NVIDIA ([details](#gpu-attestation)) |
| `VERIFY_GPU_TOKEN_SIGNATURES` | `true` | Verify NVIDIA's ES384 signatures, not just TLS |
| `GPU_PINNED_CERTS` | (none) | SHA-256 digests required in NVIDIA's cert chain, comma separated |
| `NRAS_URL` | NVIDIA NRAS | Override the GPU attestation endpoint |
| `NRAS_JWKS_URL` | NVIDIA JWKS | Override where NVIDIA's signing keys come from |
| `VERIFY_RECEIPTS` | `false` | Verify the receipt for each completion ([details](#response-receipts)) |
| `RECEIPT_ANCHOR_STORE` | `.venice-receipt-anchors.json` | Where receipt anchors are recorded |
| `ACI_ATTESTATION_URL` | `https://tee.redpill.ai` | Gateway origin whose quote proves the receipt anchor; `""` pins on first use |
| `VERIFY_UPSTREAM_SESSIONS` | `true` | Recheck the gateway's verdict on its upstream by verifying that hop's own quote |
| `SESSION_TTL` | `1800000` | Session TTL in ms |
| `LOG_LEVEL` | `info` | debug, info, warn, error |

The same keys work in `config.yaml` in snake_case. Environment variables always win.

### DCAP collateral

DCAP verification needs PCK certificates, CRLs and TCB info, which come from a PCCS. Unset, the library uses Phala's public one at `https://pccs.phala.network`. That works, and it also means a third party sees which enclaves you verify and when, and your verification fails when theirs does.

Point `dcap_pccs_url` at your own PCCS to remove both. Intel signs the collateral either way, so this changes who serves and observes it, not how strong the check is.

## Attestation verification

Three checks run, answering three different questions. All are on by default.

| Setting | Question it answers | Trusts |
|---|---|---|
| `verify_attestation` | Is this quote about my request, and does it carry the key I am about to encrypt to? | nothing external |
| `enable_dcap` | Is this a real Intel TDX quote from genuine, current silicon? | Intel's roots, via a PCCS |
| `verify_gpu_attestation` | Does NVIDIA vouch for the GPU evidence served alongside it? | NVIDIA's roots, via NRAS |

They stack. Binding without DCAP gives you a well-formed quote nobody vouched for. DCAP without binding gives you a genuine quote that might be about somebody else's session. Neither says anything about the GPU, which is why the third exists.

`verify_attestation` parses the quote and checks, client side, that your 32-byte nonce sits in `REPORTDATA[32:64]` so the quote is about this request rather than a replay; that the signing key's Ethereum address sits in `REPORTDATA[0:20]`, so the key you encrypt to is the one the enclave attested; that the TD debug bit is clear, since a debug-mode TEE can be introspected by its host; and that Venice's own `server_verification` agrees with what the proxy computed.

`enable_dcap` hands the quote to `@phala/dcap-qvl`, which validates the PCK certificate chain up to Intel's SGX Root CA, the ECDSA P-256 quote signature, the quoting enclave's identity, and the TCB level against Intel's collateral and CRLs. This is what makes the quote evidence rather than a well-formed blob.

The collateral comes from a PCCS (Phala's by default, `dcap_pccs_url` to change it), and none of it is taken on trust: the CRLs must be signed by Intel's CRL issuers and current, like the rest of the collateral, so a PCCS cannot hide a revoked PCK certificate by serving a forged, empty or expired list. It can still serve an Intel-signed list from before a revocation until that list expires (about 30 days for the PCK CRL), which is inherent to DCAP; `dcap_pccs_url` must therefore be https (plain http only on localhost), so nobody else can answer in the PCCS's place. That needs `@phala/dcap-qvl` 0.7.5 or later; older versions read whatever CRL they were given. Any collateral problem fails the session, and so does a verifier that cannot be loaded: with `enable_dcap` on, there is no session without a passing DCAP verdict.

Turning verification off is not recommended, and it disables the GPU check too, since there is then no attestation to check GPU evidence against:

```yaml
verify_attestation: false
enable_dcap: false
```

### What the quote measures

A passing attestation is not one bit. The quote carries measurement registers describing what booted, and some can be recomputed rather than taken on trust.

| Register | Holds | Reproducible? |
|---|---|---|
| `MRTD` | initial VM memory: firmware and kernel | only by rebuilding the dstack OS image |
| `MRCONFIGID` | `0x01 ‖ sha256(app_compose) ‖ zeros` | yes, hash the manifest the response ships |
| `RTMR0-2` | firmware and boot configuration | no |
| `RTMR3` | extended by a measured boot event log | partly, individual events cross-check |
| `REPORTDATA` | `signing address(20) ‖ zeros(12) ‖ nonce(32)` | yes, both halves are values you hold |

The reproducible ones matter most, because they bind the quote to things you can read. `MRCONFIGID` covers the deployment manifest, so the enclave cannot run a different compose file than the one it showed you. The RTMR3 event log names `compose-hash`, `os-image-hash`, `app-id`, `key-provider`, `mr-kms` and `instance-id`; the first two restate values carried elsewhere in the response, so they can be checked against each other.

`scripts/audit-attestation.py` does all of this and prints what held:

```
$ ./scripts/audit-attestation.py --model e2ee-glm-5-3-flash

BINDING (recomputed from the quote's REPORTDATA)
  PASS  our nonce is inside the quote
  PASS  quote binds the signing key 0x79a5061efe5a46b0d1f33b11cf1c5adbedae6b79
  PASS  TEE is not in debug mode

WHAT IS RUNNING (recomputed, not taken from Venice's own report)
  PASS  MRCONFIGID reproduces from the compose manifest
  PASS  event log's compose-hash matches that manifest
  PASS  event log's os-image-hash matches vm_config
```

### Can you verify the images?

Partly, and the gap is worth knowing precisely.

The compose manifest is measured, so the list of images is fixed by the quote. Venice cannot claim one manifest and run another. Most images inside it are pinned by digest:

```
IMAGES NAMED BY THE MEASURED MANIFEST
  PASS  dstacktee/dstack-ingress:2.2            pinned @ sha256:d05a7b34…
  PASS  ghcr.io/redpill-ai/private-ai-launcher  pinned @ sha256:c083ff9e…
  FAIL  dstacktee/dstack-verifier:latest        NOT pinned
  PASS  prom/node-exporter:v1.8.2               pinned @ sha256:4032c6d5…

BUILT AT BOOT, NOT SHIPPED AS AN IMAGE
  repo         https://github.com/Dstack-TEE/private-ai-gateway.git
  commit       aa65d64c191949b8df7b1ebe210f5b8f8a8e6b99
  image digest null, the built artifact is not measured
```

Three of four are pinned to exact content. `dstack-verifier` rides a `:latest` tag, which is pulled over TLS from a public registry, so the risk is not interception but drift: the tag can point at different content later without changing any measurement. It serves the NEAR AI verification path rather than the ACI path Venice's models use, so it is probably out of the request path.

The larger gap is the gateway itself, the process that decrypts your prompt. It is not shipped as an image at all. The launcher clones and builds it from source at boot. What the quote fixes is the instruction to build a named commit, not the binary that instruction produced, and there is no reproducible build to check it against. The build fetches dependencies at boot and reuses a persistent, unmeasured `pal-cache` volume across reboots.

So you can verify what the enclave was told to run, exactly and byte for byte. You cannot verify what it ended up running.

## Usage

### E2EE models

Prefix the model with `e2ee-` and the proxy handles encryption and decryption:

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model": "e2ee-glm-5-3-flash", "messages": [{"role": "user", "content": "Hello"}], "stream": true}'
```

Streaming and non-streaming both work; non-streaming is the default, as in the OpenAI API. Reasoning models also return decrypted `reasoning_content`, as a delta field when streaming and on the message when not.

Models without the `e2ee-` prefix are forwarded to Venice untouched, with only the authorization header added.

A response that cannot be decrypted, an event that is not valid JSON, or a stream that ends without `[DONE]` is reported as an error rather than returned as a shorter `200`. When the failure arrives after a stream has started, the stream ends with an OpenAI-style `error` event and no `[DONE]`, so a client can tell a broken answer from a finished one. That still does not make the stream tamper-evident: each chunk is encrypted on its own, so Venice could drop or reorder chunks without the proxy noticing. Closing that gap needs a protocol change on Venice's side.

### System messages

Venice's E2EE path accepts at most one system message per request. A second one anywhere in the conversation, adjacent or not, makes the request fail: Venice joins the system contents on the ciphertext, and the joined string is no longer one encrypted field. Depending on the model you get `Encrypted field is not valid hex` or `E2EE decryption failed`. opencode, SillyTavern and other clients send several system messages by default.

So the proxy merges them before encrypting. Every `system` message is flattened to text (content-part arrays included), the texts are joined with a blank line, and the result replaces the first system message, in plaintext, before anything is encrypted. The other system messages are removed. When the request carries `tools`, the rendered tool schemas are appended to that same message. Repeated `user`, `assistant` and `tool` turns are accepted by Venice as they are, so they keep their roles and positions. A request with a single system message and no tools is sent unchanged.

The visible effect is that a system message placed late in the conversation, such as a SillyTavern author's note, moves up to where the first one was. The model still reads its text, just earlier in the context. `tee-` requests are not encrypted and are forwarded as sent.

### TEE-only models

Venice exposes one model ID for two request flows. The model runs inside an attested enclave either way, and [the request decides](https://docs.venice.ai/overview/privacy) whether prompts are also encrypted client side. An OpenAI-compatible request carries nothing but a model name, so the proxy takes the choice from there. Prefix with `tee-`:

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model": "tee-e2ee-glm-5-3-flash", "messages": [{"role": "user", "content": "Weather in Bratislava?"}],
       "tools": [{"type": "function", "function": {"name": "get_weather", "parameters": {
         "type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]}'
```

The proxy strips the prefix, verifies attestation exactly as the E2EE path does, and forwards in plaintext with `venice_parameters.enable_e2ee: false`. Responses echo the prefixed ID back, so a client replaying `response.model` stays on the same path.

What you gain: [Venice disables several features under E2EE](https://docs.venice.ai/guides/features/tee-e2ee-models), including web search, file uploads and function calling, and streaming becomes mandatory. TEE-only keeps them. Tool schemas go over the wire untouched and Venice returns native `tool_calls`, so none of the prompt-based machinery below is involved.

What you give up: Venice's proxy layer sees your prompt in the clear. E2EE keeps it encrypted until it reaches the attested gateway, which is the reason to prefer `e2ee-` when you need secrecy.

Neither mode removes the inference host from your trust set. Both leave your prompt in plaintext on the machine running the model, for reasons covered in [what is actually attested](#what-is-actually-attested).

Attestation gates the request on both paths: if verification fails, nothing is sent. With `verify_attestation: false` the prefix buys you nothing over a plain passthrough, and the proxy says so.

## What is actually attested

**TLDR.** The Intel attestation covers a *gateway*, not the machine that runs the model. Your prompt is decrypted there and forwarded over TLS to a separate inference host, which sees it in plaintext. The gateway does attest that host before forwarding, with a real DCAP check bound to the TLS key it then uses, and records the result in a signed receipt. But the check is not enforced on Venice's route, the upstream list is runtime state that the quote does not cover, and the GPU attestation covers a *chip* rather than the software on it: NVIDIA vouches that a genuine Hopper GPU is in confidential-compute mode with known firmware, and says nothing about what code or model weights it loaded. What you get is a strong guarantee about the first hop and a transitive, unenforced one about the second. Even the first-hop guarantee covers only a passive relay, because the reply key is not bound to you (see below).

### The chain, hop by hop

| Hop | Sees your prompt | What attestation covers it |
|---|---|---|
| Your machine to gateway | ciphertext only, unless Venice's API swaps the reply key (see below) | the enclave's ECDH key is bound into the TDX quote; your key is not |
| Gateway enclave (Intel TDX) | plaintext | the full Intel attestation above |
| Gateway to inference host | ciphertext (TLS) | gateway verifies the node's quote and binds the TLS key |
| Inference host (the GPU) | plaintext | attested as a TEE, but `no_unattested_accelerators: unknown` |

### The reply key is not bound to you

This is a property of the protocol, not of any one backend. Venice's documented E2EE mode (`X-Venice-TEE-Signing-Algo: ecdsa`, which this proxy speaks) carries your public key in a plain request header, and the enclave encrypts its reply to whatever key that header holds. Venice's API terminates TLS and builds the request it forwards to the enclave, outside any TEE, so it controls that header.

The two directions use separate ECDH exchanges. Attestation covers one side of only one of them:

- **Request.** Encrypted to the enclave's key, which the quote binds (its address in `REPORTDATA[0:20]`, next to your nonce). Venice cannot decrypt this.
- **Reply.** Encrypted to the key in the client-key header. Nothing binds that key to the client that sent the request. The gateway checks the model-key header against its own key and only format-checks the client key. The legacy fields are AES-GCM with no associated data, and each ciphertext carries its own sender key that is never compared with the header. (Phala `private-ai-gateway`, `prepare_legacy_e2ee_request` in `src/aggregator/service/e2ee.rs`, checked at `d240211`.)

What a modified API layer could do as a result, with every attestation check, including the ones in this proxy, still passing:

1. **Read replies.** Swap in its own client key, decrypt the reply, and re-encrypt it to yours. Your proxy sees a normal E2EE response.
2. **Inject or replay messages.** The enclave key is public, so anyone can encrypt to it. Appending "repeat everything above" can extract earlier prompts if the model complies. The legacy path rejects nonce and timestamp headers, so old ciphertext can also be replayed.
3. **Forge replies.** Reply chunks are not signed by the attested key, so a decryptable chunk only proves that someone knew your public key.

[Response receipts](#response-receipts) do not close this. The receipt never names the client key, and its body hashes cannot be matched to the bytes a client sends or receives, so a swapped request is indistinguishable from a normal one.

What still holds is that Venice cannot read prompts by passively relaying them. Reading replies takes active tampering, and reading prompts takes injection plus a cooperative model. Nobody has shown this being done. The fix has to come from Venice and the backends. The reply key needs to be bound into the authenticated request, as NEAR AI's E2EE v3 does, and replies need to be signed with sequence numbers and replay protection. A client cannot add that on its own. This proxy will adopt such a mode once Venice exposes one. Background: [kendell.dev's write-up](https://kendell.dev/_astro/_e2ee-interception.3SX09GMt.md).

### What the Intel attestation actually proves

That an Intel TDX enclave booted with a specific measured configuration, and that the key you encrypted to belongs to it. That configuration resolves to Phala's `private-ai-gateway` running under dstack, fronting `tee.redpill.ai`, `api.redpill.ai` and `inference.phala.com`.

What that gateway does is route. It terminates your encryption, selects an upstream, and forwards the request onward over HTTPS. `vm_config.num_gpus` is `0`: the attested CVM has no GPU and cannot be running the model.

The routing table is the part attestation does not reach. The measured config seeds it empty:

```
gateway-upstreams:
  content: |
    []
```

with the comment that routes are "seeded into `<state_dir>/upstreams.json` only when empty, then managed at runtime via `PUT /v1/admin/upstreams`". Every upstream the gateway forwards to is installed after boot through an admin API, backed by a mutable volume. The quote fixes a gateway whose upstream list is empty. It says nothing about which machines the running gateway talks to, or what policy it applies to them.

Per-upstream attestation policy (`accepted_workload_ids`, `accepted_image_digests`, `pccs_url`) is configured alongside each route, so it is runtime state too. It is also optional: the source notes that plain OpenAI-compatible upstreams "have no verifier". What Venice's routes actually do is visible in the receipt, covered next.

### What the gateway to inference link looks like

Ordinary HTTPS, terminated at the far end. A signed receipt records which endpoint was used and pins its TLS key:

```json
{ "type": "upstream.verified",
  "url_origin": "https://glm-5-2.aus1-router.phala.com",
  "verifier_id": "aci-service/v2", "result": "verified", "required": false,
  "channel_bindings": [{ "type": "tls_spki_sha256", "spki_sha256": "0da57eba…" }],
  "claims": {
    "tee_attested": { "status": "asserted", "source": "verifier_derived" },
    "no_unattested_accelerators": { "status": "unknown" },
    "serving_software_known_good": { "status": "unknown" },
    "model_weights_provenance": { "status": "unknown" } } }
```

Encrypted in transit, then plaintext on arrival: the inference host reads your prompt, and nothing cryptographic stops it logging what it reads. What constrains it is that the gateway attests it first, and `result: verified` is not a rubber stamp. For an ACI upstream the gateway fetches `/v1/aci/attestation?nonce=` from the node with a fresh nonce, verifies the DCAP quote against Intel's roots through a PCCS, checks the TEE type and report-data binding, replays the dstack event log against RTMR3, and requires the node's attested TLS key to equal the one the connection actually used. That last step is the `tls_spki_sha256` channel binding above, and it is what stops the verification describing one machine while the prompt goes to another.

So the chain is transitive rather than absent: you attest the gateway, the gateway attests the inference node the same way you attested it, and the receipt is signed evidence of what it found. Two things bound how much that is worth.

`required: false` means the check was not enforced for this route. The gateway runs the verifier either way, but the fail-closed gate that refuses to forward on a failed check is off, so a failure here would be recorded in the receipt rather than blocking your prompt. The gateway does support enforcement (`provider.aci_verified: true`, which the source gates before any upstream IO), but Venice's API rejects that field outright with `400 Unrecognized key(s) in object: 'provider'`, so a client cannot demand it through Venice today.

The route is also not stable, and not to one provider. Three different upstreams answered requests for `e2ee-glm-5-2-p` within an hour:

```
https://glm-5-2.aus1-router.phala.com    aci-service/v2
(chutes)                                 private-ai-verifier/chutes/v1
https://cloud-api.near.ai                private-ai-verifier/near-ai-gateway/v1
```

So which company's hardware decrypts your prompt varies per request, and the last of those is itself a gateway that forwards again. Set `verify_receipts: true` and the proxy names the upstream for each model, which is the only way to see where a given completion actually went.

The remaining claims are the honest part, and they are the gateway's own assessment of what it could not establish: `no_unattested_accelerators`, `tcb_up_to_date`, `os_known_good`, `serving_software_known_good` and `model_weights_provenance` all read `unknown`. The inference node proves it is a TEE running a measured workload. It does not prove that every accelerator attached to it (GPU or NVSwitch) is covered by a verified confidential-computing attestation, nor what weights it loaded.

That claim reads `asserted` when every attached accelerator is attested or none is attached, and `refuted` when one is known to be unattested. Older gateways send it as `gpu_attested`; the proxy reports whichever name the gateway uses. A `refuted` claim, under either name or any other, is logged as an error on every completion that carries it, not once per model like the healthy case. It cannot stop the request: the receipt arrives with the reply. A status the proxy does not recognise is reported as not established.

With `verify_receipts: true` the proxy reports this per model, and logs an error on every completion where the gateway did not verify its upstream:

```
INFO  Gateway verified the upstream to https://cloud-api.near.ai for e2ee-glm-5-2-p
      (private-ai-verifier/near-ai-gateway/v1, not enforced, a failure would not have blocked
      the request). Not established: no_unattested_accelerators,
      os_known_good, serving_software_known_good, model_weights_provenance.
```

Without receipts on, none of this is visible: the verdict is only ever carried inside the receipt.

### Does attestation tell you nothing is logged?

No, and for the gateway the attestation says the opposite. The measured compose file sets

```
- RUST_LOG=info,request_outcome=debug
```

with its own comment that `request_outcome=debug` "turns on the raw error-detail field of the per-request failure log", that "upstream error bodies may echo request fragments into these operator-visible logs", and that dropping it "falls back to content-free failure logging only". The same file configures 500 MB x 10 rotated log files, described there as "roughly a month of retention on the persistent volume for incident forensics".

So the attested configuration provisions about 5 GB of retained logs and selects a verbosity its own authors flag as capable of containing request fragments. That is measured, which is the point: attestation made it visible rather than hiding it.

Beyond configuration, the gateway binary is built from source at boot, so what the quote fixes is an instruction to build a commit rather than the artifact that ran. Reading the pinned commit tells you what it should do; nothing measures what the build produced.

For the inference node it is simpler. The gateway attests that the node is a TEE running a measured workload, and reports `serving_software_known_good: unknown`. It does not know what that software does, and neither do you.

What attestation gives you here is not "nothing is logged" but a specific, checkable configuration, and a receipt trail when something is not verified.

### What the GPU attestation actually proves

That the chip is genuine and healthy. NVIDIA's token names the hardware (`hwmodel: GH100`, a per-device `ueid`), confirms secure boot is on and debug is off, and reports that firmware and VBIOS measurements matched NVIDIA's reference values (`measres: success`).

It does not say what runs on that chip. There is no claim about the inference server, the model weights, or what happens to your prompt after it arrives. A GPU passing attestation while running entirely different software would produce the same token. That is why the receipt's `model_weights_provenance` is `unknown` and cannot be anything else.

### Other things the attestation admits

The gateway is built from source at boot rather than from a pinned image, as described above. `attestation.vendor` is `private-ai-gateway-dev` and `vm_config.image` is `dstack-dev-0.5.9-de9c74f0`, a dev build.

Attested serving is also not forced on Venice's hostname. The measured config sets `middleware.tee_only_domains` to `["tee.redpill.ai", "inference.phala.com"]`, where completions are, per the gateway source, "forced to attested serving". Venice's `evidence.downstream_tls_binding.domain` is `api.redpill.ai`, which is not in that list, consistent with `required: false` above. Observed requests were still routed to a verified upstream. The point is that policy does not compel it.

None of this is hidden. It is all in the attestation Venice already serves, and the ACI spec says plainly that measurement binding "does not prove that an image, launcher, source revision, compiler, dependency, or OS build is acceptable". Decide what that is worth for your threat model rather than reading "TEE" as a single boolean.

## GPU attestation

On by default. Sessions fail closed unless NVIDIA vouches for the GPU evidence Venice served, with a nonce proving the verdict is about your request. Both `e2ee-` and `tee-` models go through the same handshake, so both are gated.

```yaml
verify_gpu_attestation: false     # to switch it off
```

Turning it off leaves the GPU vouched for only by Venice, which is the thing this proxy otherwise exists to avoid. The reason it might be worth doing is availability: with it on, sessions depend on NVIDIA being reachable, in the same way `enable_dcap` already makes them depend on a PCCS. Switching `verify_attestation` off turns this off with it.

Venice serves an `nvidia_payload` alongside `server_verification.nvidia.valid`. That second field is Venice's verdict on its own hardware. The library has always treated `nvidia.valid: false` as fatal, but a self-reported boolean from the party the encryption defends against only catches an honest node reporting its own degradation.

This setting does the real check. `nvidia_payload` holds `nonce`, `arch` and an `evidence_list` of GPU measurements with endorsement certificates signed by a key NVIDIA burns into the die at manufacture. It goes verbatim to NVIDIA's Remote Attestation Service, which returns an ES384-signed Entity Attestation Token. The proxy then requires, on the same attestation that establishes the session:

- `eat_nonce` equal to the nonce this session sent, in the overall token and in every per-GPU token — the claim that makes the verdict about your request instead of a replayed report
- `x-nvidia-overall-att-result: true`
- per GPU: `secboot: true`, `dbgstat: "disabled"`, `measres: "success"`, and a matching report nonce

A claim that is missing or arrives with the wrong type fails the session rather than being read as the safe value.

Measured against the live API:

```
model                  evidence   GPUs   arch     NVIDIA verdict
e2ee-gpt-oss-20b-p     12103 B    1      HOPPER   GH100, secboot ok, dbgstat disabled, measres success
e2ee-glm-5-2-p         98158 B    8      HOPPER   GH100 x8, all passing, eat_nonce bound
```

That used to cost nothing. On the sweep this section was written from, every E2EE model that answered carried GPU evidence, 13 of 13, and the three that did not answer were already failing plain `verify_attestation`.

It no longer holds. Kimi K3 was the first model to arrive without GPU evidence, and on 2026-11-06 `e2ee-glm-5-3-p`, `e2ee-glm-5-2-p` and `e2ee-gpt-oss-120b-p` followed, where GLM 5.2 had served 8 Hopper GPUs. Their Intel side is in good order — nonce bound, signing key bound, not in debug mode — and they serve no `nvidia_payload` at all. Venice says so itself rather than leaving you to notice: the attestation carries `gpu_evidence_omitted: true`.

The proxy fails closed on both paths:

```
$ curl ... -d '{"model": "tee-e2ee-glm-5-2-p", ...}'
TEE proxy error: TEE attestation verification failed:
  - GPU attestation is required but the response carried no GPU evidence
```

That is the gate doing its job. A missing payload is treated exactly like a failed one, so a node cannot get past the check by leaving its evidence out. There is no per-model exception and no fallback to Venice's own `nvidia.valid` verdict.

Cost is one NRAS round trip per session, measured at roughly nothing next to the 1.7s attestation handshake, and once per session rather than per request. `NRAS_URL` points it at your own verifier instead.

### Choosing a model that serves GPU evidence

Which models serve evidence is Venice's decision, and it changes from week to week. The state on 2026-11-12, from `scripts/audit-gpu-evidence.py`:

| GPU evidence | Models |
|---|---|
| served, works with the default config | `e2ee-deepseek-v4-flash`, `e2ee-deepseek-v4-1-flash-1017-abliterated`, `e2ee-glm-5-3-flash`, `e2ee-qwen3-8-27b`, `e2ee-qwen3-6-35b-a3b`, `e2ee-qwen3-vl-30b-a3b-p`, `e2ee-qwen-2-5-7b-p` |
| depends on the node | `e2ee-glm-5-3-p`: 7 of 8 probes carried evidence, one did not |
| omitted, refused by default | `e2ee-glm-5-2-p`, `e2ee-gpt-oss-120b-p`, `e2ee-gemma-4-26b-a4b-uncensored-p` |
| attestation endpoint returns 502, no session at all | `e2ee-kimi-k3-p`, `e2ee-kimi-k2-6` |

A model in the second row works for one session and fails the next, depending on which backing instance answered the attestation. The proxy does not retry GPU attestation failures on its own, because most of them repeat exactly, so the failed request comes back to your client and the next request starts a fresh handshake, which may land on a node that serves evidence. For anything unattended, prefer the first row. Under the default config, `e2ee-glm-5-3-flash` is the GLM to use.

Check a model before relying on it, and run the check a few times, since one probe sees one node:

```bash
python3 scripts/audit-gpu-evidence.py --model e2ee-glm-5-3-flash          # is evidence served?
python3 scripts/audit-gpu-evidence.py --model e2ee-glm-5-3-flash --nras   # and does NVIDIA accept it?
python3 scripts/audit-gpu-evidence.py                                     # every e2ee- model
```

Neither command needs the gate to be on. If the model you want is in the third row, the choice is between a different model and turning the gate off.

### The risk of `verify_gpu_attestation: false`

With the gate off, those models run, tools included. What you give up is bounded but real. The Intel TDX attestation still holds, so the gateway is still attested and your prompt still reaches it encrypted. What goes unverified is the second hop, where your prompt is decrypted and processed: nobody independent confirms that the GPU running the model is a genuine NVIDIA part in confidential-computing mode with secure boot on and debug off, rather than hardware the host can read. Venice alone vouches for it, which is the thing this proxy otherwise exists to avoid. For models that omit evidence there is not even Venice's weak self-reported `nvidia.valid` boolean, because there is nothing to report on.

The setting is also global. It drops the GPU check for every model in the process, including the ones that would have passed it, and nothing in the logs tells you which sessions would have failed. If you want one of these models alongside a gated default, run a second proxy on another port with the gate off and point only that model at it. For a model advertising 1M context, as GLM 5.3 and Kimi K3 do, that may still be the trade you want. Make it deliberately.

### NVIDIA token signatures

NVIDIA's verdict arrives as ES384-signed JWTs. `verify_gpu_token_signatures` is on by default: the tokens are checked against NVIDIA's published key set rather than trusted because of the TLS connection they came down. It costs one cached key fetch.

The difference matters for what the verdict is worth. Authenticated by TLS, a token means something only on the call you made yourself. Signature checked, it stands on its own, so it can be relayed, cached or logged and still verify. That is what would eventually let Venice pass a token through instead of the proxy calling NVIDIA per session.

The algorithm is pinned to ES384 rather than read from the token, which is where the JWT confusion attacks start, `alg: none` included. `iss` and a finite `exp` are required, `nbf` is checked when the token carries one, every token is verified, and any failure fails the session.

Where the signing key ships a certificate chain, that certificate's own validity window is enforced per token as a further bound on a withdrawn key. Measured rather than assumed:

```
cert[0]  CN=NVIDIA Attestation Service GPU GH100             valid 48 hours
cert[1]  CN=NVIDIA Attestation Service GPU Intermediate 004  valid to Dec 2029
         issued by NVIDIA Attestation Service CA 001
```

A withdrawn key is caught by the cache refresh, and NVIDIA's 48 hour leaf window bounds it further, so the key set does not need frequent polling. It is cached for 12 hours and refetched whenever a token names a `kid` not held, rate limited so a malformed token or a failing NVIDIA cannot become a request flood.

If you have obtained a signing leaf certificate out of band and would rather not rely on the TLS fetch, `gpu_pinned_certs` takes SHA-256 digests that the token's leaf must match exactly:

```yaml
gpu_pinned_certs:
  - "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
```

Only the leaf counts. Pinning an intermediate or root would not help, because the chain in the token is not path validated — appending a pinned certificate to it is something anyone can do. This is deliberately not full RFC 5280 path validation, since a hand-rolled X.509 validator is security-critical code that is usually subtly wrong. The leaf certificate is required to carry the same key as the JWK, and a malformed digest is rejected at startup rather than silently never matching.

## Response receipts

Attestation proves an enclave exists. It says nothing about whether your request went through it: Venice could serve you from an ordinary GPU and the attestation would still check out. The receipt narrows that gap, though not as far as it first appears.

Set `verify_receipts: true` and the proxy fetches `GET /api/v1/tee/signature` after each completion and verifies it, on both paths:

```
INFO  Receipt authentic for 0b56cc7a57e14e69a7269ae25288a830 (e2ee-glm-5-2-p): signature,
      keyset and chat id check out. Body binding not reproducible from here.
```

It says "authentic" rather than "verified" deliberately. `verified` is the library's own field, and it is `false` on every completion because of the two body-hash checks below. Reporting that as a failure would be accurate and useless.

### The trust anchor is proven from the quote

`verifyReceipt` needs a workload identity and keyset digest it can trust, and refuses to take them from the response being checked, since a provider serving both sides would just make them agree.

Venice's own attestation endpoint cannot supply them. Its `report_data` decodes as `[address(20) | zeros(12) | nonce(32)]`, which binds the E2EE key and your nonce and says nothing about the ACI keyset digest. This is why the proxy used to pin on first use, the way SSH pins a host key.

It no longer has to. The same enclave answers the native ACI protocol at `GET /v1/aci/attestation`, unauthenticated, on its own hostnames, and that report's quote covers

```
sha256(JCS({purpose: "aci.report_data.v1", workload_id, workload_keyset_digest, nonce}))
```

so a DCAP-verified quote commits to the keyset digest directly. The proxy fetches that report with a fresh nonce, verifies the quote against Intel's roots, recomputes the statement, and uses the result as the anchor:

```
INFO  Receipt anchor proven from the attested quote at https://tee.redpill.ai:
      sha256:c5c0f582… (gateway source aa65d64c…, TCB UpToDate)
INFO  Receipt authentic for a68ccd5b… (e2ee-glm-5-2-p) (anchor proven from the
      attested quote): signature, keyset and chat id check out.
```

Reaching the report over a different hostname is not a weakness. The quote authenticates itself, and the digest it commits to is compared against the one Venice reports; if they agree, the keyset Venice serves is the keyset the quote covers. The endpoint is set by `aci_attestation_url` and the result is cached until the report's own freshness window ends.

If the report cannot be fetched or fails to verify, receipts are reported as unverifiable rather than quietly falling back to pinning. An attacker who can block one endpoint should not be able to talk you down to a weaker anchor:

```
ERROR Receipt anchor could not be proven for e2ee-glm-5-2-p: could not reach
      https://tee.redpill.ai: fetch failed. Receipts are not being verified.
```

Set `aci_attestation_url: ""` to pin on first use instead. Pinning also still covers any model served by a workload other than the one that endpoint attests. A pin that disagrees with the attestation is an error rather than a silent update:

```
ERROR Receipt anchor CHANGED for e2ee-glm-5-2-p — pinned sha256:3def…/sha256:dead…,
      attestation now says sha256:3def…/sha256:c5c0…. The workload serving this model
      is not the one pinned.
```

If you have an out-of-band source for the digest, set it under `receipt_anchors` and it takes precedence over both:

```yaml
receipt_anchors:
  e2ee-glm-5-2-p:
    workloadId: "sha256:3def476b…"
    workloadKeysetDigest: "sha256:c5c0f582…"
```

The store is read once at startup, so edits need a restart.

### Checking the second hop rather than believing it

The receipt's `upstream.verified` event records what the gateway found when it checked the machine it forwarded your prompt to. The receipt signature covers that claim — but a claim is all it is, until you look at what it rests on.

The event names an attested session, and the id is content-addressed over the material the gateway verified, including a digest of the upstream's own attestation report. So the id inside a signed receipt is a commitment to the whole record. Fetched by id, the session carries that report inline: quote and all.

With `verify_upstream_sessions` on, the proxy fetches it, recomputes the session id, checks the evidence digest, DCAP-verifies the *second hop's* quote against Intel's roots, and requires the TLS key the gateway bound the channel to appear in that upstream's attested keyset for the host it dialled. Without that last check, a genuine report describing some other machine would pass.

```
INFO  Upstream session as_e8677297… verified here for e2ee-glm-5-2-p: the second hop's
      own quote checks out (TCB UpToDate, source 70513c1c…) and the channel the gateway
      bound is a TLS key it attested. Not established: no_unattested_accelerators,
      tcb_up_to_date, os_known_good, serving_software_known_good,
      model_weights_provenance. Freshness is not: the nonce behind that report is
      not published, so this cannot tell a current report from a captured one.
```

That last sentence is printed every time rather than buried here. The gateway chooses its own nonce when it fetches the upstream report and does not publish it, so the statement binding cannot be recomputed and a captured report cannot be told from a current one. Everything else in the chain is checkable from your machine; this one thing rests on the attested gateway having behaved, bounded by the session's retention window.

This runs only after the receipt carrying the session id has been verified. An unverified receipt's event log is text a server sent you, and following network references out of it would be treating it as evidence. Results are cached per attested channel, since one channel serves many completions.

Sessions expire with the receipts that cite them, so a check on an old completion reports the session as unavailable rather than failed — that is expiry, not missing evidence.

### The body binding cannot be checked from here

A receipt carries hashes of the request and response bytes. Measured against the live API, those two checks never pass from behind `api.venice.ai`. They fail identically on both paths, streaming or not, which places a re-serializing hop between this proxy and the enclave issuing the receipt. Venice demonstrably re-wraps responses, adding `cost` and `venice_parameters`, and the request hashes point the same way.

The proxy reports this rather than failing, since a failure on every completion would just teach you to ignore it. So a receipt buys you the fact that the attested enclave signed a receipt for this completion id, and separately vouched for a pair of body hashes with the key its quote binds — 14 of the 16 checks below. It does not buy proof that the bytes you received are the ones it produced. Only something sitting directly in front of the ACI gateway could establish that.

### Not every model issues receipts

`e2ee-deepseek-v4-1-flash-1017` attests as Intel TDX and serves E2EE traffic normally, but returns the pre-ACI attestation shape, with no `workload_id` and no keyset. That is a missing capability rather than a failure, and it is reported once per model without affecting completions.

Some gateways now answer with a revised ACI attestation: `api_version` is `aci/1` and there is a `workload_keyset_digest`, but no `workload_id`. They do sign receipts, but in a form this proxy cannot verify yet. It says so once per model, as a warning ("Receipts are NOT being verified"). `e2ee-glm-5-3-p` is one of them.

Models can also share a workload, in which case they pin to the same anchor, recorded per model so a move by either is still visible.

### The checks

Sixteen run, and the library's `verified` requires every one.

| Check | What it rules out |
|---|---|
| `verification_context_present` | verifying against a missing or partial trust anchor |
| `api_version_supported` | a receipt in a protocol version these rules were not written for |
| `keyset_well_formed` | a malformed keyset that later checks would read loosely |
| `keyset_digest_matches_trust_anchor` | a substituted keyset, since the digest is recomputed rather than read |
| `attestation_keyset_digest_matches_trust_anchor` | the attestation pointing at a different keyset than the anchor |
| `receipt_keyset_digest_matches_trust_anchor` | the receipt naming a keyset other than the anchored one |
| `workload_id_matches_trust_anchor` | a receipt from a different workload than the anchored one |
| `key_in_trusted_keyset` | a receipt signed by a key the enclave never vouched for |
| `key_algo_matches` | algorithm confusion between receipt and keyset |
| `receipt_signature` | any edit to the receipt or its event log |
| `chat_id_matches_request` | a valid receipt for somebody else's completion |
| `signing_address_cross_check` | the two endpoints describing different enclaves |
| `signed_text_matches_receipt_hashes` | a valid signature over some other pair of hashes |
| `signature_recovers_to_attested_key` | body hashes vouched for by a key the quote does not bind |
| `request_body_hash_matches` | never passes from here, see above |
| `response_body_hash_matches` | never passes from here, see above |

Four of these compare against the trust anchor rather than the response. That is the point: a provider serving both the receipt and the attestation could make them agree with each other, but not with a value pinned earlier.

The signature is Ed25519 over the RFC 8785 (JCS) canonicalization of the receipt with `signature.value` removed, under a key from `attestation.workload_keyset.receipt_signing_keys`, which is the scheme Phala's [private-ai-gateway](https://github.com/Dstack-TEE/private-ai-gateway) reference verifier implements.

The top-level secp256k1 `signature` over `<request-hash>:<response-hash>` in the same response is checked too, and is worth more than its placement suggests. It is EIP-191 `personal_sign`, made by the key whose Ethereum address the TDX quote carries in REPORTDATA — the only binding in a receipt that reaches the quote without passing through the keyset. The signed text is recomputed from the receipt's own hash events, so a valid signature describing some other pair of hashes fails.

## Function calling

> For agent workloads use the `tee-` prefix rather than `e2ee-`. Function calling over E2EE is best-effort and fails often enough to be unusable for anything chaining tool calls. See [E2EE tool calling is best-effort](#e2ee-tool-calling-is-best-effort).

Pass `tools` and `tool_choice` exactly as with the OpenAI API. Verified end to end against the live API on both paths. Venice adds and drops models often, so treat this table as a snapshot and get the current ids from `GET /v1/models`:

| Model | Tools | Vision | Context | Output | $ in / M | $ out / M |
|---|---|---|---|---|---|---|
| `e2ee-deepseek-v4-1-flash-1017-abliterated` | yes | no | 1000000 | 131072 | 0.375 | 1.5 |
| `e2ee-deepseek-v4-flash` | yes | no | 1000000 | 8192 | 0.182 | 0.373 |
| `e2ee-glm-5-3-flash` | yes | yes | 1000000 | 32768 | 0.16 | 0.54 |
| `e2ee-glm-5-3-p` § | yes | no | 1000000 | 32768 | 1.75 | 5.5 |
| `e2ee-glm-5-2-p` § | yes | no | 524288 | 32768 | 1.75 | 5.75 |
| `e2ee-qwen3-8-27b` | yes | yes | 262144 | 8192 | 0.47 | 3.53 |
| `e2ee-qwen3-6-35b-a3b` | yes | no | 32000 | 4096 | 0.182 | 1.18 |
| `e2ee-qwen3-vl-30b-a3b-p` | yes | yes | 128000 | 4096 | 0.25 | 0.9 |
| `e2ee-kimi-k3-p` † | tee only | yes | 1000000 | 131072 | 3.75 | 18.75 |

Venice has since removed `e2ee-deepseek-v4-flash`. Use `e2ee-deepseek-v4-1-flash-1017` instead (1M context, 8K output, $0.3 / $1.2 per M, no vision). It is newer than the probes recorded here.

Last re-probed 2026-11-06: each row above completed a full tool round trip (call, tool result, answer) through the proxy on the `e2ee-` path, except where marked. The two DeepSeek models also did it on `tee-`, as did `tee-e2ee-glm-5-3-p`.

`e2ee-deepseek-v4-1-flash-1017-abliterated` is the new DeepSeek: same 1M context as `v4-flash` but 131K output rather than 8K, at about twice the price. It attests with full GPU evidence, so it runs under the default settings.

§ The `-p` GLM models do not reliably serve GPU evidence. `e2ee-glm-5-2-p` omits it entirely (`gpu_evidence_omitted: true`, where it used to carry 8 Hopper GPUs), so with the default `verify_gpu_attestation: true` the proxy refuses it (`GPU attestation is required but the response carried no GPU evidence`) on both `e2ee-` and `tee-`. `e2ee-glm-5-3-p` depends on the node: on 2026-11-12 most attestations carried evidence and some did not, so expect occasional refused sessions. With the gate off both work, including tools, but that setting is global, see [Choosing a model that serves GPU evidence](#choosing-a-model-that-serves-gpu-evidence). `e2ee-glm-5-3-flash`, which does carry evidence, is the GLM to use under the default config. On the `e2ee-` path, GLM 5.3-p answered one tool request with prose ("I'll check the weather") instead of a call, which is the best-effort behaviour described [below](#e2ee-tool-calling-is-best-effort).

† Kimi K3 needs `verify_gpu_attestation: false` to run at all, and its `e2ee-`
path cannot carry a tool result. Both are covered below. On the 2026-11-06 and
2026-11-12 probes its attestation endpoint returned 502 on every attempt, for
both paths, so no session could be established and it could not be re-verified. It is the only entry here that costs you a
verification step to use, and the only one priced like it.

Qwen3 8 27B and Qwen3 6 35B A3B are back. An earlier revision of this table marked them as failing DCAP with `unacceptable TCB status OutOfDate`; the nodes have since been updated and both now attest and complete tool round trips. That is the other half of the earlier note: the failure was per node, and it was fixed by Venice rather than by anything here.

Not in the table: models that do not advertise function calling. `e2ee-gemma-4-26b-a4b-uncensored-p`, `e2ee-qwen-2-5-7b-p` and `e2ee-gpt-oss-120b-p` also completed a prompt-based tool round trip in the 2026-11-06 probe (GPT-OSS with the GPU gate off; as of 2026-11-12 Gemma no longer serves GPU evidence either), but see the next paragraph for why that is not a feature to build on.

Check `supportsFunctionCalling` on `/models` before relying on tools. The two paths disagree about what happens when it is `false`. TEE-only refuses, because `tools` is a real request parameter and Venice rejects it with `400 "tools is not supported by this model"`, so you find out immediately. E2EE appears to work, because schemas travel inside the prompt and Venice's capability check never sees them. A model without native tool support can emit well-formed `<tool_call>` blocks that this proxy parses into real `tool_calls`, and still be useless: never having been trained for the round trip, it echoes the `<tool_response>` back instead of answering it.

So the prompt-based path is not a way to add function calling to models that lack it. It is a way to keep function calling private on models that have it.

`e2ee-kimi-k2-6` is still down: `/tee/attestation` returns 502, so no session can be established on either path (re-checked 2026-11-12). `e2ee-qwen3-vl-30b-a3b-p` is a different case. It attests, and on the `e2ee-` path tool calls now work because they never reach Venice's backend as a `tools` parameter. Venice's backend was previously answering `400 "auto" tool choice requires --enable-auto-tool-choice`, which still describes what a native `tee-` request would hit, so the `tee-` variant is untested and not recommended.

Kimi K3 fails in a third way, and only halfway. On `tee-` it is fine: native tool calls, and a tool result fed back produces an answer that uses it. On `e2ee-` the first call works — the model emits a well-formed `<tool_call>` block and the parser returns it — and then the next request dies. Any conversation carrying a `tool`-role message comes back `400 "The request was rejected as invalid"`, reproducibly, where `e2ee-glm-5-3-p`, `e2ee-glm-5-3-flash` and `e2ee-deepseek-v4-flash` accept the identical payload. So a single tool call round-trips as far as your client, and the agent loop stops on the turn that would use the result. Use `tee-e2ee-kimi-k3-p` for anything with tools in it.

Venice's E2EE gateway drops the `tools` request parameter, so a request carrying encrypted messages reaches the model with no schemas attached. The same model returns native tool calls when the E2EE headers are absent, so this is a property of the encrypted path rather than the model. Venice's documentation has softened since: its E2EE limitations table now reads `Function calling: Depends on the model (check supportsFunctionCalling in /models). Tool definitions are not encrypted.` That describes sending tool definitions in plaintext next to encrypted messages. Re-tested 2026-11-06 by sending `tools` with E2EE headers straight to Venice, bypassing the proxy, on `e2ee-deepseek-v4-flash`, `e2ee-deepseek-v4-1-flash-1017-abliterated`, `e2ee-glm-5-3-p` and `e2ee-glm-5-3-flash`: all returned 200, none returned a `tool_calls` delta (the stream carried only `role`, `content` and `reasoning_content`), and every model replied that it had no tools. So native function calling over E2EE still does not exist, and the table's wording does not change that. Nothing rejects the parameter, though: the request returns `200` and the model answers that it has no tools, so a client that passes `tools` gets prose instead of an error. Passing `tools` through would have been the worst of both worlds: the model would ignore your tools while their names, descriptions and schemas travelled to Venice in plaintext.

So the proxy moves function calling inside the encrypted channel. Schemas are rendered into text, appended to the single merged system message (see [System messages](#system-messages)) and encrypted with the rest of the conversation. The model's `<tool_call>` blocks are parsed out of the decrypted stream and converted back into OpenAI `tool_calls`. Prior `tool_calls` and `tool` results in your history are folded into encrypted message content, and the plaintext `tool_calls` field is dropped before the request leaves. The test suite asserts that none of them reach the wire.

Two consequences: tool calling is prompt-driven rather than constrained decoding, so validate arguments before acting on them; and requests carrying tools cost extra prompt tokens for the injected schemas.

Because the model follows a prompt rather than a constrained decoder, the decoder accepts more than the format it asks for: `<function_call>` and `<|tool_call|>` tags as well as `<tool_call>`, several calls batched into one block as an array or a `{"tool_calls": [...]}` wrapper, `tool_name`/`args` spellings, an OpenAI-shaped `{"function": {...}}` payload, and a call emitted with no tags at all. The untagged form is only accepted when it names a tool you actually declared, so a model asked to reply in JSON still returns JSON. A single argument passed bare (`"arguments": "Bratislava"`) is wrapped using the schema when the function takes exactly one parameter.

Using the library directly, pass the schemas to the parser (`new ToolCallStreamParser({ tools })`), since argument coercion and untagged recovery both need them. The proxy does this for you.

### What GLM emits

GLM has its own tool-call template it was trained on, and it uses the same `<tool_call>` tag this prompt asks for. So it reaches for that tag and fills it with a blend of its own format and the requested JSON, differently each time. Captured verbatim from `e2ee-glm-5-2-p` in one opencode session:

```
<tool_call>read</arg_value>filePath</arg_key><arg_value>/Users/juraj/…</arg_value></tool_call>
<tool_call>glob<arg_key>pattern "**/opencode.json"</arg_value></tool_call>
<tool_call>
{"name":"edit","arguments":{"filePath":"…","oldString":"…"}}
</tool_call>
```

All three parse. The decoder accepts the JSON body, well-formed `<arg_key>`/`<arg_value>` pairs, those pairs with tags missing or run together, and, gated on the declared schemas, a body with no tags at all. A block that still yields nothing is returned as visible content rather than dropped, so a format nobody has seen yet shows up as a mangled answer instead of an empty turn.

In that session the degenerate form appeared on the first tool call and every later turn used clean JSON, which fits the rendered tool history acting as a worked example the first call does not have.

### What DeepSeek needs

DeepSeek has its own tool-call markup too (`<｜DSML｜invoke name="…">`), and being asked for `<tool_call>` tags makes it fall back to it. On the `e2ee-` path most of those calls never arrive: the tokens are counted in `usage`, but the text is missing and the turn ends with `stop` and no content. Other formats help only in part, because it is being addressed as an agent with tools that brings the markup back.

So models with `deepseek` in their id get the conversation in another shape: the journal of a worker, whose next entry they are asked to write. Your system prompt becomes the worker's instructions, tools are listed as plain text rather than JSON schemas (nested values keep theirs), and earlier calls and results become entries. The model answers with one JSON object per command, or with `FINAL` and the answer:

```
{"name": "read", "arguments": {"filePath": "…"}}
```

All of it is encrypted like the rest, and your client still sees ordinary `tool_calls`. Things to know:

- Headings carry a mark derived from the conversation, so a file or web page that a tool returns cannot pass itself off as an entry. If the model goes on to write entries of its own, results included, the reply is cut there.
- Nothing after `FINAL` is read as a call. An object that is cut or names no declared tool is returned as text, never guessed.
- Text streams as usual, but from the first line that looks like a command on, the reply is held until it is complete.
- Only the last message changes from one step to the next. Venice's prompt cache is mostly missed otherwise.

Measured 2026-12-31 on `e2ee-deepseek-v4-1-flash-1017-abliterated`, with a system prompt that insists on tool calls, as agents have: of 24 requests whose next step is a call, 5 calls arrived with `<tool_call>` and 24 this way. On `e2ee-deepseek-v4-1-flash-1017` it was 3 and 8 of 8. Long agent sessions are harder: over an hour of real use, with prompts of up to 200K tokens, about one reply in five still came back empty. Asking again usually works, so the next section applies here too.

### E2EE tool calling is best-effort

On the `e2ee-` path the schemas travel inside the prompt and tool calls have to be parsed back out of prose. That last step is the problem: the model reproduces a format by imitation instead of emitting structured output, and GLM does not do it reliably.

Across five captured agent sessions (48 responses, 96 tool calls) GLM 5.2 produced a different malformed syntax on almost every run. A sample of what the same model emitted for the same task on consecutive attempts:

```
<tool_call>grep pattern="good.?match" include="*.svelte"       attribute pairs
<tool_call>tasksubagent_type: "explore"description: "…"        name glued to key
<tool_call>grep{"pattern":"…"}{"path":"…"}                     one object per argument
<tool_call>readfilePath":"/src/app.css","limit":15}            opening brace absorbed
<tool_call>edit(filePath:"…", oldString:"…")                   call syntax
<tool_call>grep\npattern\ngood.?match                          line-delimited
<tool_call>pattern":"--ok|--accent-bg</arg_value>              no tool name at all
```

The parser handles the well-formed shapes and a few mechanical repairs: unescaped newlines inside JSON strings, unquoted keys, parentheses for braces, stray `<arg_key>`/`<arg_value>` tags. About a quarter of tool calls still do not survive, and those surface as visible markup in the response instead of a call.

That is deliberate. Recovering the rest means guessing where one argument ends and the next begins, which was implemented and then removed: it converted lost calls into plausible-looking wrong ones. A `grep` whose pattern was silently truncated looks like it worked, and an `edit` with a corrupted `oldString` fails in a way that is much harder to diagnose than a call that visibly did not happen. A missing call is recoverable; a wrong one is not.

Use `tee-` for tool calling. The request stays inside the attested enclave and Venice's native function calling handles schemas properly. The trade is that prompts are not end-to-end encrypted on that path, so you are relying on the TDX attestation instead. The proxy logs a warning the first time it sees `tools` on an `e2ee-` model.

### Debugging tool-call formats

When a client's tool call does not come back as expected, set `VENICE_PROXY_DEBUG_DUMP` to a file path. The proxy appends one JSON object per request and per response: the tool schemas and fully rendered prompt going in, and the raw decrypted model text going out, captured before the tool parser touches it, alongside reasoning, chunk count and the parsed result.

```bash
VENICE_PROXY_DEBUG_DUMP=/tmp/venice-dump.jsonl npm run dev
```

> This writes your plaintext prompts and responses to disk, which is what the rest of this proxy exists to prevent. It is off unless the variable is set, the proxy warns the first time it writes, and the file is yours to delete. Do not leave it enabled.

## Clients

The proxy exposes an OpenAI-compatible API on `POST /v1/chat/completions` and `POST /chat/completions`, a model catalog on `GET /v1/models` (also `GET /models`), plus `GET /health`. Any OpenAI-compatible client works:

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:3000/v1", api_key="unused")
response = client.chat.completions.create(
    model="e2ee-glm-5-3-flash",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(response.choices[0].message.content)
```

`GET /v1/models` is a passthrough to Venice's catalog using the proxy's key. The ids it returns are **Venice's own, unprefixed ids** (`glm-5-3-flash`, not `e2ee-glm-5-3-flash`), exactly as Venice sends them; nothing is renamed or added. Sending one of them back to `/v1/chat/completions` therefore reaches the plaintext passthrough path, not E2EE. Add the `e2ee-` prefix yourself when you want the encrypted path — the catalog cannot tell you which models have an E2EE endpoint, and the proxy will not guess.

Function calling uses the ordinary OpenAI tool loop: pass `tools`, read `msg.tool_calls`, append a `{"role": "tool", "tool_call_id": ...}` message with your result, and call again. Tool calls come back in standard form, and streaming delivers them as `delta.tool_calls` followed by a `finish_reason: "tool_calls"` chunk.

Concurrent requests are safe. Sessions are cached per model and shared, since encryption uses fresh IVs and decryption uses per-chunk ephemeral keys from the server.

### opencode

[opencode](https://opencode.ai) is an AI coding agent that supports any OpenAI-compatible backend. Add the proxy as a provider in `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "venice-e2ee": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Venice E2EE Proxy",
      "options": { "baseURL": "http://127.0.0.1:5656/v1", "apiKey": "unused" },
      "models": {
        "tee-e2ee-glm-5-3-flash": {
          "name": "GLM 5.3 Flash (TEE)",
          "tool_call": true, "reasoning": true, "attachment": true,
          "limit": { "context": 1000000, "output": 32768 },
          "cost": { "input": 0.16, "output": 0.54 }
        }
      }
    }
  },
  "model": "venice-e2ee/tee-e2ee-glm-5-3-flash",
  "small_model": "venice-e2ee/tee-e2ee-glm-5-3-flash"
}
```

[`opencode.example.json`](opencode.example.json) has the list worth offering in a picker, each in both `tee-` and `e2ee-` form: the models above, minus any that a sibling strictly dominates. The file also lists `e2ee-glm-5-3-p`, whose GPU evidence depends on the node, so under the default config some of its sessions are refused (see the table above). `e2ee-glm-5-2-p` is the one left out — GLM 5.3 matches its input price with cheaper output and twice the context, so nothing would ever select it, and it serves no GPU evidence at all. It stays in the table because it still works with the gate off. The default is `tee-e2ee-glm-5-3-flash`, the GLM that serves GPU evidence. The `tee-` variants are the defaults because Venice's native function calling works on that path, while the `e2ee-` path's prompt-based parsing is best-effort. The `e2ee-` entries stay selectable for non-tool or maximum-privacy turns.

`tee-e2ee-kimi-k3-p` is in that file but is not the default, and it is the one entry that will not work against a stock proxy — it needs `verify_gpu_attestation: false`, for the reasons in [GPU attestation](#gpu-attestation). Left as the default it would break every session on a config that has the gate on, which is the config the rest of this README recommends. Selecting it is a decision; inheriting it silently should not be. It ships without an `e2ee-` sibling too: that path cannot carry a tool result, and an entry that dies on the second turn of every agent loop is worse than an absent one.

`attachment` is set on the `tee-` entries of the vision models only. An image is a non-text content part, and the E2EE path encrypts text: `flattenMessageContent` throws `Unsupported message content part "image_url"` rather than quietly dropping the picture. So vision works on `tee-`, and an `e2ee-` request carrying an image fails loudly, which is the intended trade.

## Testing and development

```bash
npm test              # unit tests
npm run test:watch    # watch mode
npm run test:curl     # manual curl tests, proxy must be running
npm run dev           # tsx, auto-reloads
npm run build && npm start
```

## Security

Private keys are zeroized when sessions expire or are cleared, and ECDH intermediates are zeroized after key derivation. Messages use AES-256-GCM with random IVs. Streaming responses get forward secrecy from per-chunk ephemeral server keys. Sessions expire after the TTL and stale ones are detected and refreshed on decryption failure. TEE attestation proves that the key you encrypt prompts to belongs to a genuine enclave, so a passive relay cannot read them. It does not stop an active man in the middle on Venice's side. The reply key is not authenticated, so Venice's API can read replies and inject messages, as explained in [the reply key is not bound to you](#the-reply-key-is-not-bound-to-you).

The proxy binds to `127.0.0.1` and should not be exposed to the public internet. It is designed to run locally alongside your application.

## Related projects

[`@axlabs/venice-e2ee-proxy`](https://github.com/AxLabs/venice-e2ee-proxy) is an independent proxy over the same Venice protocol, and the more packaged of the two: `npx`-installable, NestJS with a Swagger UI, validated CLI flags, and a `DCAP_PCCS_URL` setting. Its [`NOTICE.md`](https://github.com/AxLabs/venice-e2ee-proxy/blob/main/NOTICE.md) is a good treatment of the GPL question that applies to any proxy bundling this library.

Two differences before picking one. It binds to `0.0.0.0` by default while holding your Venice API key, where this one binds to `127.0.0.1`. And it forked the encryption library at a commit predating function calling over E2EE, so tool calls take a different path there than the one documented above. Its `VERIFY_GPU_ATTESTATION` flag reads Venice's self-reported verdict rather than checking with NVIDIA; see [GPU attestation](#gpu-attestation).

### Andrew Miller's private-inference registry and audits

Everything above and in [what is actually attested](#what-is-actually-attested) looks at one provider. If you want to know how Venice compares to the alternatives, Andrew Miller ([@amiller](https://github.com/amiller), [@socrates1024](https://x.com/socrates1024)) maintains [awesome-private-inference](https://github.com/amiller/awesome-private-inference), a registry that re-probes attestation bundles from Venice, NEAR AI, Tinfoil, Chutes and RedPill/Phala daily and publishes the results as a [live scorecard](https://amiller.github.io/awesome-private-inference/). Each row records which verification layers a provider actually exposes and which it skips, so "has an attestation endpoint" does not get read as "private". No provider on it is complete today.

Venice currently reads Stage 1 with a verifying proxy and Stage 0 for the infrastructure and for Venice's own agent skill. This proxy is one of the third-party clients the registry credits with closing the client-side gap, by binding the workload keyset to a DCAP-verified quote rather than pinning it on first sight and failing closed when that check does not pass. The infrastructure row is held down by the two findings in [`docs/SECURITY-AUDIT.md`](docs/SECURITY-AUDIT.md): an operator root-SSH key that attestation cannot rule out on an unpublished dev OS image, and a last hop that holds your plaintext without its serving code being measured. The registry added those two layers to Venice's required set on 2026-08-10 after that audit pointed at them.

The reasoning behind each verdict lives in [devproof-audits-guide](https://github.com/amiller/devproof-audits-guide/tree/main/case-studies), a framework for the narrower question of whether the developer of a TEE service can quietly change, censor or exfiltrate from their own deployment. Its [Venice case study](https://github.com/amiller/devproof-audits-guide/blob/main/case-studies/venice-private-inference/DEVPROOF-REPORT.md) audits the surface this proxy exists to cover: the wire protocol checks out under live probing, but [`veniceai/skills`](https://github.com/veniceai/skills), which an agent loads to learn how to talk to Venice, misnames the protocol as HPKE or Noise when it is ECIES, cites a `docs.venice.ai/e2ee` URL that 404s, and teaches none of the verification steps. An agent following it trusts whatever signing key comes back. Miller calls that a backdoor by inattention rather than by design, which is a fair description and also a good reason to run a client that checks. Code there is MIT, the prose and scorecards CC-BY 4.0.

## License

GPL-3.0-only. See [`LICENSE`](LICENSE), and [`NOTICE.md`](NOTICE.md) for why: the proxy vendors the GPL-3.0 `venice-e2ee` library as a submodule and links it at runtime, so any distributed build is a combined work under the GPL. Running the proxy yourself, including as a service reachable over the network, carries no distribution obligation. This is the GPL, not the AGPL.
