/**
 * With `enable_dcap` on, no session exists without a passing DCAP verdict.
 *
 * The verifier itself is replaced here: `venice-e2ee`'s own tests run real
 * Intel collateral through it (forged, tampered and expired CRLs). These tests
 * check the proxy's side of the contract: a verifier that rejects the
 * collateral, or one that cannot be loaded, stops the session instead of
 * downgrading it to a binding-only check.
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { deriveEthAddress, generateKeypair, fromHex, toHex } from 'venice-e2ee';
import type { ProxyConfig } from '../src/config.js';

const tee = generateKeypair();
let attestationRequests = 0;
let mockVenice: http.Server;
let baseUrl: string;

/** A minimal TDX v4 quote whose REPORTDATA binds `tee`'s key and the nonce. */
function boundQuote(nonceHex: string): string {
  const quote = new Uint8Array(632);
  quote[0] = 4; // version
  quote[4] = 0x81; // TDX
  const reportData = new Uint8Array(64);
  reportData.set(deriveEthAddress(tee.pubKeyHex), 0);
  reportData.set(fromHex(nonceHex), 32);
  quote.set(reportData, 568);
  return toHex(quote);
}

beforeAll(async () => {
  mockVenice = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/tee/attestation')) {
      attestationRequests++;
      const url = new URL(`http://localhost${req.url}`);
      const nonce = url.searchParams.get('nonce') ?? '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          verified: true,
          nonce,
          model: url.searchParams.get('model'),
          signing_key: tee.pubKeyHex,
          intel_quote: boundQuote(nonce),
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mockVenice.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(mockVenice.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => mockVenice.close(() => resolve()));
});

afterEach(() => {
  vi.doUnmock('venice-e2ee/dcap');
  vi.resetModules();
  attestationRequests = 0;
});

function config(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    venice_api_key: 'test-key',
    venice_base_url: baseUrl,
    verify_attestation: true,
    enable_dcap: true,
    verify_receipts: false,
    receipt_anchor_store: path.join(os.tmpdir(), `venice-anchors-dcap-${process.pid}.json`),
    receipt_anchors: {},
    session_ttl: 1800000,
    log_level: 'error',
    ...overrides,
  } as ProxyConfig;
}

async function managerWith(verifier: () => Promise<{ status: string; advisoryIds: string[] }>, cfg = config()) {
  vi.doMock('venice-e2ee/dcap', () => ({
    createDcapVerifier: () => verifier,
    assertDcapVerifierAvailable: async () => {},
  }));
  const { SessionManager } = await import('../src/session-manager.js');
  return new SessionManager(cfg);
}

describe('DCAP fails closed in the proxy', () => {
  it('opens a session when the quote verifies (control)', async () => {
    const mgr = await managerWith(async () => ({ status: 'UpToDate', advisoryIds: [] }));
    try {
      const { session } = await mgr.getSession('e2ee-test-model');
      expect(session.attestation?.dcapVerified).toBe(true);
    } finally {
      mgr.destroy();
    }
  });

  it('refuses the session when the collateral does not verify', async () => {
    const mgr = await managerWith(async () => {
      throw new Error('CRL signature is invalid');
    });
    try {
      await expect(mgr.getSession('e2ee-test-model')).rejects.toThrow(/CRL signature is invalid/);
    } finally {
      mgr.destroy();
    }
  });

  it('refuses the session on an unacceptable TCB status', async () => {
    const mgr = await managerWith(async () => ({ status: 'Revoked', advisoryIds: [] }));
    try {
      await expect(mgr.getSession('e2ee-test-model')).rejects.toThrow(/unacceptable TCB status Revoked/);
    } finally {
      mgr.destroy();
    }
  });

  it('refuses to run, before asking Venice for anything, when the verifier cannot be loaded', async () => {
    vi.doMock('venice-e2ee/dcap', () => {
      throw new Error('Cannot find package @phala/dcap-qvl');
    });
    const { SessionManager } = await import('../src/session-manager.js');
    const mgr = new SessionManager(config());
    try {
      await expect(mgr.getSession('e2ee-test-model')).rejects.toThrow(/enable_dcap is on/);
      expect(attestationRequests).toBe(0);
    } finally {
      mgr.destroy();
    }
  });

  it('refuses to run when the installed dcap-qvl cannot authenticate CRLs', async () => {
    vi.doMock('venice-e2ee/dcap', () => ({
      createDcapVerifier: () => async () => ({ status: 'UpToDate', advisoryIds: [] }),
      assertDcapVerifierAvailable: async () => {
        throw new Error('The installed @phala/dcap-qvl does not authenticate CRLs');
      },
    }));
    const { SessionManager } = await import('../src/session-manager.js');
    const mgr = new SessionManager(config());
    try {
      await expect(mgr.getSession('e2ee-test-model')).rejects.toThrow(/does not authenticate CRLs/);
      expect(attestationRequests).toBe(0);
    } finally {
      mgr.destroy();
    }
  });

  it('does not ask for DCAP when it is switched off', async () => {
    const verifier = vi.fn(async () => ({ status: 'UpToDate', advisoryIds: [] }));
    const mgr = await managerWith(verifier, config({ enable_dcap: false }));
    try {
      const { session } = await mgr.getSession('e2ee-test-model');
      expect(session.attestation?.dcapVerified).toBe(false);
      expect(verifier).not.toHaveBeenCalled();
    } finally {
      mgr.destroy();
    }
  });
});
