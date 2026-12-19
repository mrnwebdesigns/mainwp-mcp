/** Protocol fixtures only. No real Dashboard or child is contacted. */
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { type Ability, clearCache, initRateLimiter } from './abilities.js';
import { createServer } from './index.js';
import { executeTool, getTools, clearToolsCache } from './tools.js';
import { handleReadResource } from './resources.js';
import { resetSessionData } from './session.js';
import {
  clearMaintenanceState,
  maintenanceTools,
  maintenanceStatus,
  MAINTENANCE_CONTRACT,
  MAINTENANCE_TOOLS,
  PREPARATION_CONTRACT,
} from './mrn-maintenance.js';
import { makeBaseConfig, makeMockLogger } from '../tests/helpers/config.js';

const hash = (v: unknown) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const receipt = {
  site_id: 7,
  nonce: 'abcdef123456',
  receipt: 'fixture-only-backup-receipt-123456',
};
const nativeReceipt = {
  site_id: receipt.site_id,
  nonce: '6d726e6d' + 'a'.repeat(32),
  receipt: 'fixture-only-native-maintenance-receipt-123456',
};
const base = {
  site_id: 7,
  site_url: 'https://site.example',
  items: [{ slug: 'example/example.php', from: '6.35', to: '6.36' }],
  backup_receipt: receipt,
};
const config = makeBaseConfig({
  dashboardUrl: 'https://wpcontrol.mrndev.io',
  skipSslVerify: false,
  requestTimeout: 30_000,
  abilityNamespaces: ['mainwp', 'mrn-mainwp'],
  allowedTools: [...MAINTENANCE_TOOLS, 'mrn_mainwp__get_database_backup_status_v1', 'get_site_v1'],
});
const logger = makeMockLogger();
const names = ['preflight-maintenance-v1', 'execute-maintenance-v1', 'read-maintenance-state-v1'];
function ability(name: string, destructive = false, readonly = false): Ability {
  return {
    name: 'mrn-mainwp/' + name,
    label: name,
    description: name,
    category: 'mrn-mainwp',
    input_schema: { type: 'object', properties: {} },
    meta: {
      annotations: { destructive, readonly, idempotent: !destructive },
      mrn_maintenance_contract: MAINTENANCE_CONTRACT,
    } as Ability['meta'],
  };
}
let catalog: Ability[];
let requests: Array<{ name: string; input: Record<string, unknown> }>;
let planHash: string;
let planPatch: (value: Record<string, unknown>) => Record<string, unknown>;
let readPatch: (value: Record<string, unknown>) => Record<string, unknown>;
let outcomePatch: (value: Record<string, unknown>) => Record<string, unknown>;
let readLost: boolean;
let executeMode: 'success' | 'partial' | 'lost';
let operations: number;
let receiptPatch: Record<string, unknown>;
let completionDelay: number;
let completionPatch: (value: Record<string, unknown>) => Record<string, unknown>;
let preparations: Map<string, { started: number; result: Record<string, unknown> }>;
function enableCompletion() {
  for (const a of catalog.filter(a => names.some(name => a.name === 'mrn-mainwp/' + name)))
    (a.meta as Record<string, unknown>).mrn_maintenance_preparation_contract = PREPARATION_CONTRACT;
  const reader = ability('read-maintenance-preflight-v1', false, true);
  (reader.meta as Record<string, unknown>).mrn_maintenance_preparation_contract =
    PREPARATION_CONTRACT;
  catalog.push(reader);
}
const call = (
  input: Record<string, unknown> = base,
  name: string = MAINTENANCE_TOOLS[0],
  c = config
) => executeTool(c, name, input, logger);
const body = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(r.content[0].text);
const writes = () => requests.filter(r => r.name === 'mrn-mainwp/' + names[1]);
async function issued(): Promise<void> {
  const r = await call(
    { site_id: 7, nonce: receipt.nonce },
    'mrn_mainwp__get_database_backup_status_v1'
  );
  expect(r.isError).not.toBe(true);
}
async function preview(
  input = base,
  name: string = MAINTENANCE_TOOLS[0]
): Promise<Record<string, unknown>> {
  const r = await call(input, name);
  expect(r.isError).not.toBe(true);
  return body(r);
}
async function confirmed(input = base, name: string = MAINTENANCE_TOOLS[0]) {
  const p = await preview(input, name);
  return call(
    { ...input, confirm: true, user_confirmed: true, confirmation_token: p.confirmation_token },
    name
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  clearCache();
  clearToolsCache();
  clearMaintenanceState();
  resetSessionData();
  initRateLimiter(0);
  catalog = [
    ability('get-database-backup-status-v1'),
    ...names.map((n, i) => ability(n, i === 1, i === 2)),
    { ...ability('get-site-v1', false, true), name: 'mainwp/get-site-v1' },
  ];
  requests = [];
  planHash = 'a'.repeat(64);
  planPatch = v => v;
  readPatch = v => v;
  outcomePatch = v => v;
  readLost = false;
  executeMode = 'success';
  operations = 0;
  receiptPatch = {};
  completionDelay = 0;
  completionPatch = v => v;
  preparations = new Map();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (raw: string, options: RequestInit) => {
      const url = new URL(raw);
      if (!url.pathname.endsWith('/run')) return new Response(JSON.stringify(catalog));
      const name = decodeURIComponent(url.pathname.split('/abilities/')[1].slice(0, -4));
      const input = options.body
        ? JSON.parse(String(options.body)).input
        : url.searchParams.has('input_json')
          ? JSON.parse(url.searchParams.get('input_json')!)
          : Object.fromEntries(
              [...url.searchParams].map(([k, v]) => [k.replace(/^input\[([^\]]+)\]$/, '$1'), v])
            );
      requests.push({ name, input });
      if (name.endsWith('/get-database-backup-status-v1'))
        return new Response(
          JSON.stringify({ ...receipt, status: 'complete', receipt_ttl: 7200, ...receiptPatch })
        );
      if (name.endsWith('/preflight-maintenance-v1')) {
        const { attempt_id, ...normalized } = input;
        const result = planPatch({
          contract: MAINTENANCE_CONTRACT,
          ready: true,
          site_id: input.site_id,
          site_url: input.site_url,
          kind: input.kind,
          items: input.items,
          input_sha256: hash(normalized),
          plan_sha256: planHash,
          backup: {
            provider: 'updraftplus',
            site_id: input.site_id,
            nonce: receipt.nonce,
            receipt_sha256: hash(receipt.receipt),
            database_only: true,
            remote_verified: true,
            completed_at: Date.now() - 1000,
            expires_at: Date.now() + 600_000,
          },
        });
        if (typeof attempt_id === 'string') {
          preparations.set(attempt_id, { started: Date.now(), result });
          if (completionDelay)
            return new Promise((_resolve, reject) => {
              options.signal?.addEventListener('abort', () =>
                reject(new DOMException('', 'AbortError'))
              );
            });
          return new Response(JSON.stringify({ ...result, preparation_id: attempt_id }));
        }
        return new Response(JSON.stringify(result));
      }
      if (name.endsWith('/read-maintenance-preflight-v1')) {
        const { attempt_id } = input;
        const saved = preparations.get(String(attempt_id));
        const complete = saved && Date.now() - saved.started >= completionDelay;
        return new Response(
          JSON.stringify(
            completionPatch({
              contract: PREPARATION_CONTRACT,
              attempt_id,
              input_sha256: input.input_sha256,
              status: complete ? 'complete' : 'pending',
              result: complete ? saved.result : null,
              error: null,
            })
          )
        );
      }
      if (name.endsWith('/execute-maintenance-v1')) {
        operations++;
        if (executeMode === 'lost') throw Error('simulated response loss');
        return new Response(
          JSON.stringify(
            outcomePatch({
              contract: MAINTENANCE_CONTRACT,
              status: executeMode === 'partial' ? 'partial' : 'complete',
              request_id: input.request_id,
              site_id: input.site_id,
              site_url: input.site_url,
              plan_sha256: input.plan_sha256,
            })
          )
        );
      }
      if (name.endsWith('/read-maintenance-state-v1')) {
        if (readLost) throw Error('simulated readback loss');
        return new Response(
          JSON.stringify(
            readPatch({
              contract: MAINTENANCE_CONTRACT,
              site_id: 7,
              site_url: base.site_url,
              kind: 'plugin',
              request_id: input.request_id,
              plan_sha256: input.plan_sha256,
              items: base.items.map(i => ({ slug: i.slug, version: i.to })),
              unrelated_unchanged: true,
              core_unchanged: true,
            })
          )
        );
      }
      if (name === 'mainwp/get-site-v1') return new Response(JSON.stringify({ id: 7 }));
      throw Error('Unexpected fixture request');
    })
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('bounded original preparation recovery', () => {
  it('binds each immediate preparation and confirmation to a fresh private attempt', async () => {
    enableCompletion();
    await issued();
    const result = await confirmed();
    expect(body(result).status).toBe('VERIFIED');
    const prepared = requests.filter(r => r.name.endsWith('/preflight-maintenance-v1'));
    expect(prepared).toHaveLength(2);
    expect(prepared[0].input.attempt_id).not.toBe(prepared[1].input.attempt_id);
    expect(writes()[0].input.attempt_id).toBe(prepared[1].input.attempt_id);
    expect(writes()).toHaveLength(1);
    expect(operations).toBe(1);
  });

  it('recovers the original 157-second preparation after the 90-second HTTP abort', async () => {
    vi.useFakeTimers();
    enableCompletion();
    completionDelay = 157_274;
    await issued();
    let settled = false;
    const pending = call().then(result => {
      settled = true;
      return result;
    });
    await vi.waitFor(() => expect(preparations.size).toBe(1));
    await vi.advanceTimersByTimeAsync(91_000);
    expect(settled).toBe(false);
    expect(writes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(70_000);
    const result = await pending;
    expect(result.isError).not.toBe(true);
    expect(body(result).status).toBe('CONFIRMATION_REQUIRED');
    expect(requests.filter(r => r.name.endsWith('/preflight-maintenance-v1'))).toHaveLength(1);
    const reads = requests.filter(r => r.name.endsWith('/read-maintenance-preflight-v1'));
    expect(reads.length).toBeGreaterThan(1);
    expect(new Set(reads.map(r => r.input.attempt_id)).size).toBe(1);
    expect(reads[0].input.attempt_id).toBe([...preparations.keys()][0]);
    expect(reads.every(r => !('backup_receipt' in r.input) && !('items' in r.input))).toBe(true);
    for (const [url] of vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).includes('/read-maintenance-preflight-v1/'))) {
      expect(String(url)).not.toContain(receipt.receipt);
      expect(String(url)).not.toContain(receipt.nonce);
    }
    expect(writes()).toEqual([]);
  });

  it.each(['attempt_id', 'input_sha256', 'contract'])(
    'refuses a mismatched recovery %s',
    async field => {
      vi.useFakeTimers();
      enableCompletion();
      completionDelay = 1;
      completionPatch = v => ({ ...v, [field]: 'foreign' });
      await issued();
      const pending = call();
      await vi.waitFor(() => expect(preparations.size).toBe(1));
      await vi.advanceTimersByTimeAsync(90_001);
      expect(body(await pending).error.data).toMatchObject({
        code: 'preparation_binding',
        execution_attempted: false,
        automatic_retry: false,
      });
      expect(writes()).toEqual([]);
    }
  );

  it('cannot turn pending metadata into a prepared plan', async () => {
    vi.useFakeTimers();
    enableCompletion();
    completionDelay = 1;
    completionPatch = v => ({ ...v, status: 'pending' });
    await issued();
    const pending = call();
    await vi.waitFor(() => expect(preparations.size).toBe(1));
    await vi.advanceTimersByTimeAsync(90_001);
    expect(body(await pending).error.data.code).toBe('preparation_contract');
    expect(writes()).toEqual([]);
  });

  it('stops bounded pending reads without restarting preparation or dispatching an update', async () => {
    vi.useFakeTimers();
    enableCompletion();
    completionDelay = Infinity;
    await issued();
    const pending = call();
    await vi.waitFor(() => expect(preparations.size).toBe(1));
    await vi.advanceTimersByTimeAsync(240_001);
    expect(body(await pending).error.data).toMatchObject({
      code: 'preparation_wait_expired',
      execution_attempted: false,
      automatic_retry: false,
    });
    expect(requests.filter(r => r.name.endsWith('/preflight-maintenance-v1'))).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it('honors cancellation during recovery without retrying work', async () => {
    vi.useFakeTimers();
    enableCompletion();
    completionDelay = Infinity;
    await issued();
    const controller = new AbortController();
    const pending = executeTool(config, MAINTENANCE_TOOLS[0], base, logger, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(preparations.size).toBe(1));
    await vi.advanceTimersByTimeAsync(91_000);
    controller.abort();
    expect((await pending).isError).toBe(true);
    expect(writes()).toEqual([]);
    expect(requests.filter(r => r.name.endsWith('/preflight-maintenance-v1'))).toHaveLength(1);
  });

  it.each(['missing', 'blocked', 'nonreadonly', 'wrong_contract'])(
    'refuses a %s companion instead of silently using legacy transport',
    async mode => {
      enableCompletion();
      const helper = catalog.at(-1)!;
      if (mode === 'missing') catalog.pop();
      if (mode === 'nonreadonly') helper.meta!.annotations!.readonly = false;
      if (mode === 'wrong_contract')
        (helper.meta as Record<string, unknown>).mrn_maintenance_preparation_contract = 'wrong';
      const c =
        mode === 'blocked'
          ? { ...config, blockedTools: ['mrn_mainwp__read_maintenance_preflight_v1'] }
          : config;
      await issued();
      expect((await call(base, MAINTENANCE_TOOLS[0], c)).isError).toBe(true);
      expect(requests.filter(r => r.name.endsWith('/preflight-maintenance-v1'))).toEqual([]);
      expect(writes()).toEqual([]);
    }
  );

  it('does not retry a lost execute response even with completion recovery enabled', async () => {
    enableCompletion();
    await issued();
    executeMode = 'lost';
    const result = body(await confirmed());
    expect(result.status).toBe('OUTCOME_UNKNOWN');
    expect(result.automatic_retry).toBe(false);
    expect(operations).toBe(1);
    expect(writes()).toHaveLength(1);
  });
});

describe('MRN maintenance through the public executor', () => {
  it('binds trailing-slash aliases to the same exact site and confirmation', async () => {
    await issued();
    const p = await preview({ ...base, site_url: base.site_url + '/' });
    expect(p.site_url).toBe(base.site_url);
    expect(
      body(
        await call({
          ...base,
          confirm: true,
          user_confirmed: true,
          confirmation_token: p.confirmation_token,
        })
      ).status
    ).toBe('VERIFIED');
    expect(writes()).toHaveLength(1);
  });
  it.each([
    'https://site.example//',
    'https://site.example/?x=1',
    'https://site.example/#fragment',
    'https://site.example:443/',
    'https://site.example./',
    'http://site.example/',
  ])('refuses ambiguous site URL %s', async site_url => {
    await issued();
    expect((await call({ ...base, site_url })).isError).toBe(true);
    expect(writes()).toHaveLength(0);
  });
  it('reports material stale-state components and never writes', async () => {
    await issued();
    const component = 'plugins:example/example.php:tree';
    let tree = 'c'.repeat(64);
    planPatch = v => ({ ...v, state_fingerprints: { [component]: tree } });
    const p = await preview();
    tree = 'd'.repeat(64);
    planHash = 'b'.repeat(64);
    const result = body(
      await call({
        ...base,
        confirm: true,
        user_confirmed: true,
        confirmation_token: p.confirmation_token,
      })
    );
    expect(result.error.data).toMatchObject({
      reason: 'material_state_changed',
      execution_attempted: false,
      changes: [{ component, previous_sha256: 'c'.repeat(64), current_sha256: tree }],
    });
    expect(writes()).toHaveLength(0);
  });
  it('expires the local confirmation at the retained server plan deadline', async () => {
    await issued();
    const expires = Date.now() + 20_000;
    planPatch = v => ({ ...v, expires_at: expires });
    const p = await preview();
    expect(p.expires_at).toBe(expires);
    vi.spyOn(Date, 'now').mockReturnValue(expires + 1);
    expect(
      (
        await call({
          ...base,
          confirm: true,
          user_confirmed: true,
          confirmation_token: p.confirmation_token,
        })
      ).isError
    ).toBe(true);
    expect(writes()).toHaveLength(0);
  });
  it('reports per-item preflight failures without reflecting arbitrary provider text', async () => {
    await issued();
    planPatch = v => ({
      ...v,
      ready: false,
      failure: {
        stage: 'child_package',
        code: 'package_invalid',
        secret: receipt.receipt,
        items: [
          {
            slug: base.items[0].slug,
            success: false,
            stage: 'child_download',
            code: 'download_http_denied',
            secret: receipt.receipt,
          },
        ],
      },
    });
    const result = await call();
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(receipt.receipt);
    expect(body(result).error.data.failure).toMatchObject({
      stage: 'child_package',
      code: 'package_invalid',
      items: [
        {
          slug: base.items[0].slug,
          success: false,
          stage: 'child_download',
          code: 'download_http_denied',
        },
      ],
    });
    expect(writes()).toHaveLength(0);
  });
  it.each([
    'update_not_offered',
    'update_ignored_site',
    'update_ignored_global',
    'update_ignored_site_flag',
    'preview_permission_denied',
    'preview_input_invalid',
    'preview_output_invalid',
    'preview_native_error',
    'preview_site_failed',
    'preview_scope',
    'preview_site_identity',
    'preview_schema',
    'preview_selection',
  ])(
    'preserves closed native preview refusal %s without exposing native data or writing',
    async code => {
      await issued();
      planPatch = v => ({
        ...v,
        ready: false,
        failure: {
          stage: 'dashboard_inventory',
          code,
          message: receipt.receipt,
          native_error: { code: 'private-native-error', credential: receipt.receipt },
          items: [
            {
              slug: base.items[0].slug,
              success: false,
              stage: 'dashboard_inventory',
              code,
              secret: receipt.receipt,
            },
          ],
        },
      });
      const result = await call();
      expect(body(result).error).toMatchObject({
        message: 'MAINTENANCE_PREFLIGHT_FAILED',
        data: {
          failure: {
            stage: 'dashboard_inventory',
            code,
            items: [
              { slug: base.items[0].slug, success: false, stage: 'dashboard_inventory', code },
            ],
          },
          execution_attempted: false,
        },
      });
      expect(JSON.stringify(result)).not.toContain(receipt.receipt);
      expect(JSON.stringify(result)).not.toContain('private-native-error');
      expect(writes()).toHaveLength(0);
    }
  );
  it.each([
    ['ETIMEDOUT', 'provider_request_timeout'],
    ['ENOTFOUND', 'provider_dns_failed'],
    ['ECONNREFUSED', 'provider_connection_failed'],
    ['CERT_HAS_EXPIRED', 'provider_tls_failed'],
    ['private-unrecognized-code', 'provider_transport_failed'],
  ])(
    'classifies typed preflight transport failure %s without reflecting secrets',
    async (code, expected) => {
      await issued();
      const fixture = vi.mocked(fetch).getMockImplementation()!;
      let attempts = 0;
      vi.mocked(fetch).mockImplementation((raw, options) => {
        if (!String(raw).includes('/preflight-maintenance-v1/run')) return fixture(raw, options);
        attempts++;
        throw Object.assign(new TypeError(receipt.receipt), { cause: { code } });
      });
      const response = await call();
      expect(body(response).error).toMatchObject({
        message: 'MAINTENANCE_PREFLIGHT_FAILED',
        data: {
          stage: 'dashboard_preflight',
          code: expected,
          timeout_ms: 90_000,
          execution_attempted: false,
          automatic_retry: false,
        },
      });
      expect(JSON.stringify(response)).not.toContain(receipt.receipt);
      expect(JSON.stringify(response)).not.toContain('private-unrecognized-code');
      expect(body(response).error.data.input_sha256).toBe(
        hash({
          kind: 'plugin',
          site_id: base.site_id,
          site_url: base.site_url,
          items: base.items,
          major_overrides: [],
          backup_receipt: receipt,
        })
      );
      expect(attempts).toBe(1);
      expect(writes()).toEqual([]);
    }
  );
  it.each([
    [401, 'provider_authentication_rejected'],
    [403, 'provider_http_forbidden'],
    [429, 'provider_rate_limited'],
    [502, 'provider_http_error'],
    [504, 'provider_gateway_timeout'],
    [524, 'provider_gateway_timeout'],
  ])('reports preflight HTTP %s without reflecting the upstream body', async (status, expected) => {
    await issued();
    const fixture = vi.mocked(fetch).getMockImplementation()!;
    let attempts = 0;
    vi.mocked(fetch).mockImplementation((raw, options) => {
      if (!String(raw).includes('/preflight-maintenance-v1/run')) return fixture(raw, options);
      attempts++;
      return Promise.resolve(new Response(receipt.receipt, { status }));
    });
    const response = await call();
    expect(body(response).error.data).toMatchObject({
      code: expected,
      http_status: status,
      execution_attempted: false,
      automatic_retry: false,
    });
    expect(JSON.stringify(response)).not.toContain(receipt.receipt);
    expect(attempts).toBe(1);
    expect(writes()).toEqual([]);
  });
  it('distinguishes a malformed provider response from transport and qualified-contract failures', async () => {
    await issued();
    const fixture = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((raw, options) =>
      String(raw).includes('/preflight-maintenance-v1/run')
        ? Promise.resolve(new Response('<html>' + receipt.receipt + '</html>'))
        : fixture(raw, options)
    );
    const response = await call();
    expect(body(response).error.data.code).toBe('provider_invalid_response');
    expect(JSON.stringify(response)).not.toContain(receipt.receipt);
    expect(writes()).toEqual([]);
  });
  it('distinguishes failed child preinstall with unchanged installed state', async () => {
    await issued();
    executeMode = 'partial';
    const item = {
      slug: base.items[0].slug,
      success: false,
      stage: 'child_preinstall',
      code: 'stale_preinstall',
      replacement_started: false,
    };
    outcomePatch = v => ({ ...v, results: [item] });
    readPatch = v => ({
      ...v,
      items: base.items.map(i => ({ slug: i.slug, version: i.from })),
      installed_state_changed: false,
      change_reached_site: false,
      provider_status: 'partial',
      results: [item],
    });
    expect(body(await confirmed())).toMatchObject({
      status: 'PARTIAL_OR_UNVERIFIED',
      failure_stage: 'child_execution',
      item_results: [item],
      installed_verified: false,
      provider_succeeded: false,
      change_reached_site: false,
      installed_state_changed: false,
      installed_items: [{ slug: base.items[0].slug, version: base.items[0].from }],
      automatic_retry: false,
    });
  });
  it.each(['missing', 'partial', 'duplicate', 'unknown'])(
    'keeps %s legacy replacement evidence unknown',
    async evidence => {
      await issued();
      executeMode = 'partial';
      const input = {
        ...base,
        items: [...base.items, { slug: 'second/second.php', from: '1.0', to: '1.1' }],
      };
      readPatch = v => ({
        ...v,
        items: input.items.map(i => ({ slug: i.slug, version: i.from })),
        installed_state_changed: false,
        change_reached_site: false,
        provider_status: evidence === 'unknown' ? 'outcome_unknown' : 'partial',
        results:
          evidence === 'missing'
            ? input.items.map(i => ({ slug: i.slug, success: false }))
            : evidence === 'partial'
              ? [{ slug: input.items[0].slug, success: false, replacement_started: false }]
              : input.items.map((i, index) => ({
                  slug: evidence === 'duplicate' ? input.items[0].slug : i.slug,
                  success: false,
                  replacement_started: false,
                  index,
                })),
      });
      expect(body(await confirmed(input))).toMatchObject({
        status: 'PARTIAL_OR_UNVERIFIED',
        change_reached_site: 'unknown',
        installed_state_changed: false,
        automatic_retry: false,
      });
    }
  );
  it('names a lost independent readback and retains child diagnostics without retry', async () => {
    await issued();
    readLost = true;
    const result = body(await confirmed());
    expect(result).toMatchObject({
      status: 'READBACK_REQUIRED',
      failure: { stage: 'independent_readback' },
      change_reached_site: 'unknown',
      automatic_retry: false,
    });
    expect(operations).toBe(1);
  });
  it('does not attribute another operation diagnostic when readback is lost', async () => {
    await issued();
    readLost = true;
    outcomePatch = v => ({
      ...v,
      request_id: 'another-operation',
      results: [
        {
          slug: base.items[0].slug,
          success: false,
          stage: 'child_update',
          code: 'native_update_failed',
        },
      ],
    });
    expect(body(await confirmed())).toMatchObject({
      status: 'READBACK_REQUIRED',
      item_results: [],
      change_reached_site: 'unknown',
      automatic_retry: false,
    });
  });
  it('adds exactly two opted-in tools and preserves the existing namespace surface', async () => {
    expect((await getTools(config, logger)).map(t => t.name).sort()).toEqual(
      [...config.allowedTools!].sort()
    );
    expect(maintenanceTools({ ...config, allowedTools: undefined })).toEqual([]);
    expect(
      (await getTools({ ...config, blockedTools: [MAINTENANCE_TOOLS[0]] })).some(
        t => t.name === MAINTENANCE_TOOLS[0]
      )
    ).toBe(false);
    expect(maintenanceTools(config)[0].inputSchema.properties).not.toHaveProperty('core');
  });
  it('keeps raw updates, batch/core, install, activation and deletion unexposed', async () => {
    for (const name of [
      'update_site_plugins_v1',
      'update_site_themes_v1',
      'update_site_core_v1',
      'run_updates_v1',
      'update_all_v1',
      'delete_site_plugins_v1',
      'install_site_plugins_v1',
      'activate_site_plugins_v1',
      'deactivate_site_plugins_v1',
    ])
      expect((await call(base, name)).isError).toBe(true);
    expect(requests).toEqual([]);
  });
  it.each([
    ['absent receipt', { ...base, backup_receipt: undefined }],
    [
      'forged receipt',
      { ...base, backup_receipt: { ...receipt, receipt: 'never-issued-receipt-123456789' } },
    ],
    ['other site', { ...base, backup_receipt: { ...receipt, site_id: 8 } }],
    ['empty selection', { ...base, items: [] }],
    ['unknown version', { ...base, items: [{ ...base.items[0], to: 'unknown' }] }],
    ['downgrade', { ...base, items: [{ ...base.items[0], to: '6.34' }] }],
    ['unchanged', { ...base, items: [{ ...base.items[0], to: '6.35' }] }],
    ['core injection', { ...base, type: 'core' }],
    ['extra nested input', { ...base, items: [{ ...base.items[0], core: true }] }],
    ['credential URL', { ...base, site_url: 'https://person:pass@site.example' }],
    ['non HTTPS', { ...base, site_url: 'http://site.example' }],
    ['URL query', { ...base, site_url: 'https://site.example?other=1' }],
    ['duplicate selection', { ...base, items: [base.items[0], base.items[0]] }],
  ])('refuses %s without a provider write', async (_label, input) => {
    await issued();
    expect((await call(input)).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('requires receipt provenance from this principal and process', async () => {
    expect((await call()).isError).toBe(true);
    await issued();
    expect(
      (await call(base, MAINTENANCE_TOOLS[0], { ...config, username: 'another' })).isError
    ).toBe(true);
    clearMaintenanceState();
    expect((await call()).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('refuses expired receipts even if the wall clock moves backward', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    await issued();
    clock.mockReturnValue(7200_001);
    vi.setSystemTime(now - 1_000);
    expect((await call()).isError).toBe(true);
    expect(writes()).toEqual([]);
    clock.mockRestore();
  });
  it('refuses an expired human confirmation without any write', async () => {
    vi.useFakeTimers();
    await issued();
    const p = await preview();
    vi.advanceTimersByTime(300_001);
    const r = await call({
      ...base,
      confirm: true,
      user_confirmed: true,
      confirmation_token: p.confirmation_token,
    });
    expect(r.isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('preserves the existing session response budget', async () => {
    await issued();
    const r = await call(base, MAINTENANCE_TOOLS[0], { ...config, maxSessionData: 1 });
    expect(r.isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it.each([30_000, 240_000])(
    'bounds each phase without changing other tools or the configured %ims deadline',
    async requestTimeout => {
      const c = { ...config, requestTimeout };
      const before = { ...c };
      const timer = vi.spyOn(globalThis, 'setTimeout');
      const fetchFixture = vi.mocked(fetch).getMockImplementation()!;
      const observed: Array<{ name: string; timeout: unknown }> = [];
      vi.mocked(fetch).mockImplementation((raw, options) => {
        const url = new URL(String(raw));
        if (url.pathname.endsWith('/run'))
          observed.push({
            name: decodeURIComponent(url.pathname.split('/abilities/')[1].slice(0, -4)),
            timeout: timer.mock.calls.at(-1)?.[1],
          });
        return fetchFixture(raw, options);
      });
      const r = await call(
        { site_id: 7, nonce: receipt.nonce },
        'mrn_mainwp__get_database_backup_status_v1',
        c
      );
      expect(r.isError).not.toBe(true);
      const p = body(await call(base, MAINTENANCE_TOOLS[0], c));
      expect(
        (
          await call(
            {
              ...base,
              confirm: true,
              user_confirmed: true,
              confirmation_token: p.confirmation_token,
            },
            MAINTENANCE_TOOLS[0],
            c
          )
        ).isError
      ).not.toBe(true);
      expect((await call({ site_id: 7 }, 'get_site_v1', c)).isError).not.toBe(true);
      expect(observed).toEqual([
        { name: 'mrn-mainwp/get-database-backup-status-v1', timeout: requestTimeout },
        { name: 'mrn-mainwp/' + names[0], timeout: Math.max(requestTimeout, 90_000) },
        { name: 'mrn-mainwp/' + names[0], timeout: Math.max(requestTimeout, 90_000) },
        { name: 'mrn-mainwp/' + names[1], timeout: Math.max(requestTimeout, 180_000) },
        { name: 'mrn-mainwp/' + names[2], timeout: Math.max(requestTimeout, 90_000) },
        { name: 'mainwp/get-site-v1', timeout: requestTimeout },
      ]);
      expect(c).toEqual(before);
      expect(operations).toBe(1);
    }
  );
  it('waits beyond 30s but stops at the bounded preflight deadline without retrying', async () => {
    vi.useFakeTimers();
    await issued();
    const fixture = vi.mocked(fetch).getMockImplementation()!;
    let preflights = 0;
    vi.mocked(fetch).mockImplementation((raw, options) => {
      if (!String(raw).includes('/preflight-maintenance-v1/run')) return fixture(raw, options);
      preflights++;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () =>
          reject(new DOMException('', 'AbortError'))
        );
      });
    });
    let settled = false;
    const pending = call().then(r => {
      settled = true;
      return r;
    });
    await vi.waitFor(() => expect(preflights).toBe(1));
    await vi.advanceTimersByTimeAsync(30_001);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(body(await pending).error).toMatchObject({
      message: 'MAINTENANCE_PREFLIGHT_FAILED',
      data: {
        code: 'provider_request_timeout',
        timeout_ms: 90_000,
        execution_attempted: false,
        automatic_retry: false,
      },
    });
    expect(preflights).toBe(1);
    expect(writes()).toEqual([]);
  });
  it('honors external cancellation during a longer preflight wait without a write', async () => {
    vi.useFakeTimers();
    await issued();
    const fixture = vi.mocked(fetch).getMockImplementation()!;
    let started = false;
    vi.mocked(fetch).mockImplementation((raw, options) => {
      if (!String(raw).includes('/preflight-maintenance-v1/run')) return fixture(raw, options);
      started = true;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () =>
          reject(new DOMException('', 'AbortError'))
        );
      });
    });
    const controller = new AbortController();
    const pending = executeTool(config, MAINTENANCE_TOOLS[0], base, logger, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(started).toBe(true));
    controller.abort();
    const response = await pending;
    expect(response.isError).toBe(true);
    expect(body(response).error.data.code).toBe('provider_request_cancelled');
    expect(writes()).toEqual([]);
  });
  it.each(['failed', 'running', 'pending'])('does not trust a %s backup response', async status => {
    receiptPatch = { status };
    await issued();
    expect((await call()).isError).toBe(true);
  });
  it.each([0, -1, 7201, '7200'])('rejects invalid receipt TTL %s', async receipt_ttl => {
    receiptPatch = { receipt_ttl };
    await issued();
    expect((await call()).isError).toBe(true);
  });
  it.each([
    { provider: 'mainwp-native' },
    { provider: 'kinsta' },
    { remote_verified: false },
    { sent_remote: false },
    { provider: 'mainwp-native', remote_verified: false, sent_remote: false },
    { provider: 'mainwp-private-db', remote_verified: false },
  ])('does not accept non-Updraft or local-only status as legacy provenance %j', async patch => {
    receiptPatch = patch;
    await issued();
    const response = await call();
    expect(response.isError).toBe(true);
    expect(JSON.stringify(body(response))).toContain('MAINTENANCE_BACKUP_UNPROVEN_OR_EXPIRED');
    expect(requests.map(r => r.name)).toEqual(['mrn-mainwp/get-database-backup-status-v1']);
  });
  it.each(['012345abcde', '012345abcdef0', 'ABCDEF123456', 'abcdef123456\n'])(
    'rejects an out-of-contract nonce without contacting a maintenance provider %j',
    async nonce => {
      receiptPatch = { nonce };
      const backup = { ...receipt, nonce };
      await call({ site_id: 7, nonce }, 'mrn_mainwp__get_database_backup_status_v1');
      expect((await call({ ...base, backup_receipt: backup })).isError).toBe(true);
      expect(requests.every(r => r.name === 'mrn-mainwp/get-database-backup-status-v1')).toBe(true);
    }
  );
  it('passes native Kinsta status through the generic tool and keeps it out of legacy maintenance', async () => {
    const nonce = '6b696e73' + 'a'.repeat(32);
    receiptPatch = { nonce, provider: 'kinsta' };
    const status = await call({ site_id: 7, nonce }, 'mrn_mainwp__get_database_backup_status_v1');
    expect(status.isError).not.toBe(true);
    expect(body(status)).toMatchObject({ site_id: 7, nonce, provider: 'kinsta' });
    const response = await call({ ...base, backup_receipt: { ...receipt, nonce } });
    expect(response.isError).toBe(true);
    expect(requests.map(r => r.name)).toEqual(['mrn-mainwp/get-database-backup-status-v1']);
  });
  it.each(MAINTENANCE_TOOLS)(
    'refuses a protected Dashboard-local maintenance receipt before invoking %s',
    async name => {
      const items =
        name === MAINTENANCE_TOOLS[0] ? base.items : [{ ...base.items[0], slug: 'example' }];
      const response = await call({ ...base, items, backup_receipt: nativeReceipt }, name);
      expect(response.isError).toBe(true);
      expect(requests).toEqual([]);
    }
  );
  it('refuses a Dashboard-local attestation during legacy confirmation revalidation', async () => {
    await issued();
    const plan = await preview();
    planPatch = value => {
      const issuedAt = Date.now() - 1_000;
      return {
        ...value,
        backup: {
          provider: 'mainwp-private-db',
          site_id: nativeReceipt.site_id,
          nonce: nativeReceipt.nonce,
          receipt_sha256: hash(nativeReceipt.receipt),
          database_only: true,
          dashboard_local_verified: true,
          remote_verified: false,
          checkpoint_sha256: hash('fixture-only-maintenance-checkpoint'),
          completed_at: issuedAt,
          expires_at: issuedAt + 900_000,
        },
      };
    };
    const response = await call({
      ...base,
      confirm: true,
      user_confirmed: true,
      confirmation_token: plan.confirmation_token,
    });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(body(response))).toContain('MAINTENANCE_REMOTE_BACKUP_UNVERIFIED');
    expect(writes()).toEqual([]);
  });
  it('blocks a leading digit change irrespective of provider flags', async () => {
    await issued();
    const r = await call({ ...base, items: [{ ...base.items[0], to: '7.0' }] });
    expect(JSON.stringify(body(r))).toContain('MAINTENANCE_MAJOR_VERSION_BLOCKED');
    expect(requests).toHaveLength(1);
  });
  it('binds a major override to one plugin and exact versions', async () => {
    await issued();
    const item = { ...base.items[0], to: '7.0' };
    const input = {
      ...base,
      items: [item],
      major_overrides: [{ ...item, reason: 'Explicit owner approval for this exact plugin.' }],
    };
    const p = await preview(input);
    expect(p.items).toEqual([item]);
    expect(writes()).toEqual([]);
    expect(
      (await call({ ...input, major_overrides: [{ ...input.major_overrides[0], to: '8.0' }] }))
        .isError
    ).toBe(true);
    expect((await call({ ...input, major_overrides: true })).isError).toBe(true);
  });
  it('allows minor theme previews and refuses theme major overrides', async () => {
    await issued();
    const item = { slug: 'example', from: '2.4', to: '2.5' };
    expect((await preview({ ...base, items: [item] }, MAINTENANCE_TOOLS[1])).kind).toBe('theme');
    expect(
      (await call({ ...base, items: [{ ...item, to: '3.0' }] }, MAINTENANCE_TOOLS[1])).isError
    ).toBe(true);
  });
  it.each([
    { safeMode: true },
    { requireUserConfirmation: false },
    { dashboardUrl: 'https://other.example' },
    { skipSslVerify: true },
    { blockedTools: [MAINTENANCE_TOOLS[0]] },
    { abilityNamespaces: ['mainwp'] as ['mainwp'] },
  ])('does not bypass policy %j', async patch => {
    await issued();
    expect((await call(base, MAINTENANCE_TOOLS[0], { ...config, ...patch })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('reports a missing provider and never falls back to stock updates', async () => {
    await issued();
    catalog = catalog.filter(a => !a.name.includes('maintenance'));
    const r = await call();
    expect(r.isError).toBe(true);
    expect(JSON.stringify(body(r))).toContain('MAINTENANCE_PROVIDER_REQUIRED');
    expect(maintenanceStatus(config, catalog)).toMatchObject({
      execution_ready: false,
      provider_ready: false,
      core_enabled: false,
      stock_update_fallback: false,
    });
    expect(writes()).toEqual([]);
  });
  it('requires the exact provider contract and destructive classifications', async () => {
    await issued();
    Reflect.deleteProperty(catalog[1].meta!.annotations!, 'destructive');
    expect((await call()).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it.each([
    'remote_verified',
    'sent_remote',
    'database_only',
    'provider',
    'nonce',
    'receipt_sha256',
    'site_id',
  ])('refuses invalid backup attestation %s', async key => {
    await issued();
    planPatch = value => ({ ...value, backup: { ...(value.backup as object), [key]: false } });
    expect((await call()).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('refuses expired and future server backup attestations', async () => {
    await issued();
    planPatch = v => ({
      ...v,
      backup: { ...(v.backup as object), completed_at: Date.now() + 1_000 },
    });
    expect((await call()).isError).toBe(true);
    planPatch = v => ({ ...v, backup: { ...(v.backup as object), expires_at: Date.now() - 1 } });
    expect((await call()).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('requires a preview, exact token, and explicit human-confirmed flag', async () => {
    await issued();
    expect((await call({ ...base, confirm: true, user_confirmed: true })).isError).toBe(true);
    const p = await preview();
    const again = await call({ ...base, confirm: true, confirmation_token: p.confirmation_token });
    expect(again.isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('rejects changed or expired previews and refreshes server state before writing', async () => {
    await issued();
    const p = await preview();
    planHash = 'b'.repeat(64);
    expect(
      (
        await call({
          ...base,
          confirm: true,
          user_confirmed: true,
          confirmation_token: p.confirmation_token,
        })
      ).isError
    ).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('does not permit a changed item selection with an existing confirmation', async () => {
    await issued();
    const p = await preview();
    const r = await call({
      ...base,
      items: [{ ...base.items[0], to: '6.37' }],
      confirm: true,
      user_confirmed: true,
      confirmation_token: p.confirmation_token,
    });
    expect(r.isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('executes once, independently reads back, and withholds secrets from audit and result', async () => {
    await issued();
    const p = await preview();
    const input = {
      ...base,
      confirm: true,
      user_confirmed: true,
      confirmation_token: p.confirmation_token,
    };
    const r = await call(input);
    expect(body(r).status).toBe('VERIFIED');
    expect(operations).toBe(1);
    expect(requests.at(-1)?.name).toBe('mrn-mainwp/read-maintenance-state-v1');
    expect((await call(input)).isError).toBe(true);
    expect(operations).toBe(1);
    expect(JSON.stringify([r, vi.mocked(logger.info).mock.calls])).not.toContain(receipt.receipt);
  });
  it('consumes confirmation synchronously under concurrent requests', async () => {
    await issued();
    const p = await preview();
    const input = {
      ...base,
      confirm: true,
      user_confirmed: true,
      confirmation_token: p.confirmation_token,
    };
    const result = await Promise.all([call(input), call(input)]);
    expect(result.filter(r => body(r).status === 'VERIFIED')).toHaveLength(1);
    expect(operations).toBe(1);
  });
  it('canonicalizes receipt property order for the PHP provider digest', async () => {
    await issued();
    const preview = body(
      await call({
        ...base,
        backup_receipt: {
          receipt: receipt.receipt,
          nonce: receipt.nonce,
          site_id: receipt.site_id,
        },
      })
    );
    const result = body(
      await call({
        ...base,
        confirm: true,
        user_confirmed: true,
        confirmation_token: preview.confirmation_token,
      })
    );
    expect(result.status).toBe('VERIFIED');
    const input = requests.find(r => r.name.endsWith('/preflight-maintenance-v1'))!.input;
    expect(Object.keys(input.backup_receipt as object)).toEqual(['site_id', 'nonce', 'receipt']);
  });
  it('does not retry a lost write response', async () => {
    await issued();
    executeMode = 'lost';
    const r = await confirmed();
    expect(body(r)).toMatchObject({ status: 'OUTCOME_UNKNOWN', automatic_retry: false });
    expect(r.isError).toBe(true);
    expect(operations).toBe(1);
  });
  it('reports partial provider failures even when installed versions match', async () => {
    await issued();
    executeMode = 'partial';
    expect(body(await confirmed()).status).toBe('PARTIAL_OR_UNVERIFIED');
  });
  it.each(['unrelated_unchanged', 'core_unchanged'])('requires independent %s proof', async key => {
    await issued();
    readPatch = v => ({ ...v, [key]: false });
    expect(body(await confirmed()).status).toBe('PARTIAL_OR_UNVERIFIED');
  });
  it('exposes local schemas and provider availability in resources without changing other tools', async () => {
    const r = await handleReadResource(
      config,
      'mainwp://help/tool/' + MAINTENANCE_TOOLS[0],
      logger
    );
    expect(JSON.parse(r.contents[0].text).implementation).toBe('local-mrn-maintenance-gate');
  });
  it.each(['request_id', 'plan_sha256'])('refuses readback from another %s', async key => {
    await issued();
    readPatch = v => ({ ...v, [key]: 'different-operation' });
    expect(body(await confirmed()).status).toBe('PARTIAL_OR_UNVERIFIED');
  });
  it('discovers and refuses unsafe execution over the actual MCP handlers', async () => {
    catalog = catalog.filter(a => !a.name.includes('maintenance'));
    const { server } = await createServer(config);
    const client = new Client({ name: 'maintenance-fixture', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    try {
      expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(
        [...config.allowedTools!].sort()
      );
      const r = await client.callTool({ name: MAINTENANCE_TOOLS[0], arguments: base });
      expect(r.isError).toBe(true);
      expect(writes()).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
