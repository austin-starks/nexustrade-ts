/** Contract tests for PortfolioHandle. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  NexusTradeClient,
  createPortfolio,
  type JsonObject,
  type RequestOptions,
  type Transport,
} from "../src/client.ts";
import { PortfolioHandle } from "../src/portfolio.ts";
import { portfolio } from "../src/generated/ntSdk.generated.ts";

class FakeTransport implements Transport {
  readonly calls: Array<{
    method: string;
    path: string;
    body: JsonObject | undefined;
    idempotencyKey: string | undefined;
  }> = [];
  private readonly responses: JsonObject[];

  constructor(responses: JsonObject[]) {
    this.responses = [...responses];
  }

  async request(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<JsonObject> {
    this.calls.push({
      method,
      path,
      body: options.body,
      idempotencyKey: options.idempotencyKey,
    });
    const next = this.responses.shift();
    if (!next) throw new Error("FakeTransport ran out of responses");
    return next;
  }
}

describe("PortfolioHandle", () => {
  it("builder returns a handle that serializes without id", () => {
    const book = portfolio("Momentum", []);
    assert.ok(book instanceof PortfolioHandle);
    assert.equal(book.id, null);
    assert.equal(book.name, "Momentum");
    const encoded = JSON.parse(JSON.stringify(book)) as JsonObject;
    assert.equal(encoded.name, "Momentum");
    assert.equal(encoded.id, undefined);
  });

  it("save sets id without leaking it into the body", async () => {
    const transport = new FakeTransport([
      { portfolio: { portfolioId: "chat-1", portfolioName: "Momentum" } },
    ]);
    const book = new PortfolioHandle(
      { name: "Momentum", strategies: [{ name: "s" }] },
      { transport },
    );

    await book.save({ idempotencyKey: "mom-v1" });

    assert.equal(book.id, "chat-1");
    assert.equal(transport.calls[0]?.body?.name, "Momentum");
    assert.equal(transport.calls[0]?.body?.id, undefined);
  });

  it("sends a fetched policy's stock eligibility and never its automation", () => {
    const policy = {
      schemaVersion: 2,
      revision: 4,
      stockEligibility: {
        minimumMarketCapUsd: 500_000_000,
        maximumMarketCapUsd: null,
        industryFilter: {
          mode: "INCLUDE_ONLY",
          match: "ALL",
          industries: ["artificialIntelligence", "biotechnology"],
        },
        missingMarketCapBehavior: "EXCLUDE",
        shareClassBehavior: "ONE_PER_COMPANY",
        missingIndustryBehavior: "EXCLUDE_WHEN_FILTER_SET",
        appliesTo: "DYNAMIC_STOCK_UNIVERSES",
      },
      automatedApproval: {
        enabled: false,
        maxAutomatedTradesPerDay: 2,
        countingUnit: "TRADE_ACTION",
        dailyWindow: "AMERICA_NEW_YORK_CALENDAR_DAY",
      },
    };
    const book = new PortfolioHandle({
      name: "Policy",
      strategies: [],
      policy,
    });

    assert.deepEqual(book.policy, policy);
    assert.deepEqual(book.toJSON().policy, {
      stockEligibility: {
        minimumMarketCapUsd: 500_000_000,
        maximumMarketCapUsd: null,
        industryFilter: {
          mode: "INCLUDE_ONLY",
          match: "ALL",
          industries: ["artificialIntelligence", "biotechnology"],
        },
        missingMarketCapBehavior: "EXCLUDE",
        shareClassBehavior: "ONE_PER_COMPANY",
      },
    });
  });

  it("authors a pairs book's eligibility through portfolio() and save()", async () => {
    const transport = new FakeTransport([
      { portfolio: { portfolioId: "chat-9", portfolioName: "GOOG/GOOGL pair" } },
    ]);
    const book = portfolio("GOOG/GOOGL pair", [], {
      policy: { stockEligibility: { shareClassBehavior: "ALL_CLASSES", minimumMarketCapUsd: 0 } },
    });

    await book.save({ idempotencyKey: "pair-v1", transport });

    assert.deepEqual(transport.calls[0]?.body?.policy, {
      stockEligibility: { shareClassBehavior: "ALL_CLASSES", minimumMarketCapUsd: 0 },
    });
    assert.equal(book.policy, undefined);
  });

  it("setStockEligibility replaces the authored eligibility", () => {
    const book = new PortfolioHandle({ name: "Small caps", strategies: [] });
    assert.equal(book.toJSON().policy, undefined);

    book.setStockEligibility({ minimumMarketCapUsd: 300_000_000, maximumMarketCapUsd: 2_000_000_000 });

    assert.deepEqual(book.toJSON().policy, {
      stockEligibility: { minimumMarketCapUsd: 300_000_000, maximumMarketCapUsd: 2_000_000_000 },
    });
  });

  for (const policy of [
    { automatedApproval: { enabled: true } },
    { stockEligibility: { minimumMarketCapUsd: 0 }, automatedApproval: { enabled: true } },
    { stockEligibility: { minimumMarketCapUsd: 0 }, automationAcknowledged: true },
    { stockEligibility: {}, revision: 3 },
  ]) {
    it(`refuses to author ${JSON.stringify(policy)}`, () => {
      assert.throws(
        () => new PortfolioHandle({ name: "Book", strategies: [], policy } as unknown as JsonObject),
        TypeError,
      );
    });
  }

  it("reads a policy that keeps names with no market cap", () => {
    // The politician copy bots: no floor, and ETFs and unsized filers kept.
    const policy = {
      schemaVersion: 2,
      revision: 1,
      stockEligibility: {
        minimumMarketCapUsd: 0,
        maximumMarketCapUsd: null,
        industryFilter: { mode: "ALL", match: "ANY", industries: [] },
        missingMarketCapBehavior: "INCLUDE",
        shareClassBehavior: "ONE_PER_COMPANY",
        missingIndustryBehavior: "EXCLUDE_WHEN_FILTER_SET",
        appliesTo: "DYNAMIC_STOCK_UNIVERSES",
      },
      automatedApproval: {
        enabled: false,
        maxAutomatedTradesPerDay: 2,
        countingUnit: "TRADE_ACTION",
        dailyWindow: "AMERICA_NEW_YORK_CALENDAR_DAY",
      },
    };
    const book = new PortfolioHandle({ name: "Copy Nancy Pelosi", strategies: [], policy });

    assert.deepEqual(book.policy, policy);
  });

  it("reads a pairs policy that holds every share class", () => {
    const policy = {
      schemaVersion: 2,
      revision: 3,
      stockEligibility: {
        minimumMarketCapUsd: 0,
        maximumMarketCapUsd: null,
        industryFilter: { mode: "ALL", match: "ANY", industries: [] },
        missingMarketCapBehavior: "EXCLUDE",
        shareClassBehavior: "ALL_CLASSES",
        missingIndustryBehavior: "EXCLUDE_WHEN_FILTER_SET",
        appliesTo: "DYNAMIC_STOCK_UNIVERSES",
      },
      automatedApproval: {
        enabled: false,
        maxAutomatedTradesPerDay: 2,
        countingUnit: "TRADE_ACTION",
        dailyWindow: "AMERICA_NEW_YORK_CALENDAR_DAY",
      },
    };
    const book = new PortfolioHandle({ name: "GOOG/GOOGL pair", strategies: [], policy });

    assert.deepEqual(book.policy, policy);
  });

  it("backtest prefers portfolioId once saved", async () => {
    const transport = new FakeTransport([
      { operations: [{ id: "bt-1", kind: "backtest", status: "running" }] },
    ]);
    const book = new PortfolioHandle(
      { name: "Momentum", strategies: [] },
      { id: "chat-1", transport },
    );

    await book.backtest({
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      idempotencyKey: "bt-v1",
    });

    const body = transport.calls[0]?.body as JsonObject;
    const backtests = body.backtests as JsonObject[];
    assert.equal(backtests[0]?.portfolioId, "chat-1");
    assert.equal(backtests[0]?.portfolio, undefined);
  });

  it("backtest forwards a typed baselineAsset", async () => {
    const transport = new FakeTransport([
      { operations: [{ id: "bt-2", kind: "backtest", status: "running" }] },
    ]);
    const book = new PortfolioHandle(
      { name: "Momentum", strategies: [] },
      { id: "chat-1", transport },
    );

    await book.backtest({
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      idempotencyKey: "bt-asset-v1",
      baselineAsset: { type: "Cryptocurrency", symbol: "BTC-USD" },
    });

    const body = transport.calls[0]?.body as JsonObject;
    const backtests = body.backtests as JsonObject[];
    assert.deepEqual(backtests[0]?.baselineAsset, {
      type: "Cryptocurrency",
      symbol: "BTC-USD",
    });
    assert.equal(backtests[0]?.baseline, undefined);
  });

  it("deploy returns a different id than save", async () => {
    const transport = new FakeTransport([
      {
        deployment: {
          portfolioId: "paper-9",
          chatPortfolioId: "chat-1",
          name: "Momentum",
          outcome: "minted",
        },
      },
    ]);
    const client = new NexusTradeClient({ transport });
    const result = await client.deploy("chat-1", { frequency: "Constant" });

    assert.equal(result.portfolioId, "paper-9");
    assert.equal(result.chatPortfolioId, "chat-1");
    assert.equal(transport.calls[0]?.path, "portfolios/chat-1/deploy");
  });
});

describe("PortfolioHandle hostile payloads", () => {
  /**
   * `JSON.parse` exposes `__proto__` as an own enumerable key, so a plain
   * `this[key] = value` copy loop replaces the instance prototype and the
   * handle silently loses save/deploy/toJSON — the failure only shows up later
   * as "portfolio.save is not a function".
   */
  it("keeps its prototype when the payload carries __proto__", () => {
    const payload = JSON.parse(
      '{"portfolioId":"p-1","name":"Momentum","strategies":[],' +
        '"__proto__":{"pwned":true}}',
    ) as JsonObject;

    const handle = PortfolioHandle.from(payload);

    assert.equal(Object.getPrototypeOf(handle), PortfolioHandle.prototype);
    assert.equal(typeof handle.save, "function");
    assert.equal(typeof handle.deploy, "function");
    assert.equal(typeof handle.toJSON, "function");
    assert.equal(
      (handle as unknown as { pwned?: boolean }).pwned,
      undefined,
    );
  });

  it("drops non-object entries from strategies", () => {
    // The server contract says objects; anything else would have been cast
    // straight through to Strategy[] and blown up downstream instead of here.
    const handle = PortfolioHandle.from({
      name: "Momentum",
      strategies: ["not-a-strategy", 42, null, { name: "Buy" }],
    } as unknown as JsonObject);

    assert.equal(handle.strategies.length, 1);
    assert.equal(JSON.stringify(handle.toJSON().strategies), '[{"name":"Buy"}]');
  });

  it("still omits id from toJSON after an unknown-key copy", () => {
    const handle = PortfolioHandle.from({
      portfolioId: "p-1",
      name: "Momentum",
      strategies: [],
      someFutureField: "kept",
    } as unknown as JsonObject);

    const body = handle.toJSON();
    assert.equal("id" in body, false);
    assert.equal(body.someFutureField, "kept");
    assert.equal(handle.id, "p-1");
  });

  it("preserves deployment, cashSettlement, cash, buyingPower, and extra wire fields across toJSON, save, backtest, and createPortfolio", async () => {
    const book = portfolio("Intraday", [], {
      initialValue: 50_000,
      cashSettlement: "T1",
      deployment: {
        frequency: "OpenClose",
        openDelayMinutes: 15,
        closeLeadMinutes: 10,
      },
    });
    book.cash = 12_500;
    book.buyingPower = 25_000;
    const encoded = book.toJSON();
    assert.equal(encoded.cash, 12_500);
    assert.equal(encoded.buyingPower, 25_000);
    assert.equal(encoded.cashSettlement, "T1");
    assert.deepEqual(encoded.deployment, {
      frequency: "OpenClose",
      openDelayMinutes: 15,
      closeLeadMinutes: 10,
    });
    assert.equal("id" in encoded, false);

    // Wire-constructed PortfolioHandle preserves cash, buyingPower, cashSettlement, deployment.
    const fromWire = PortfolioHandle.from({
      portfolioId: "p-wire",
      name: "FromWire",
      strategies: [],
      cash: 8_000,
      buyingPower: 16_000,
      cashSettlement: "T1",
      deployment: { frequency: "Constant" },
    });
    assert.equal(fromWire.toJSON().cash, 8_000);
    assert.equal(fromWire.toJSON().buyingPower, 16_000);
    assert.equal(fromWire.toJSON().cashSettlement, "T1");
    assert.deepEqual(fromWire.toJSON().deployment, { frequency: "Constant" });

    // Null cashSettlement is also preserved explicitly (e.g. clearing T1).
    const cleared = portfolio("Cleared", [], { cashSettlement: null });
    assert.equal(cleared.toJSON().cashSettlement, null);

    // Exported createPortfolio wrapper accepts PortfolioHandle directly without TS2345.
    const transport = new FakeTransport([
      { portfolio: { portfolioId: "chat-42", portfolioName: "Intraday" } },
      { operations: [{ id: "bt-42", kind: "backtest", status: "queued" }] },
    ]);
    const client = new NexusTradeClient({ transport });
    await createPortfolio(book, { idempotencyKey: "cp-v1", client });
    assert.equal(transport.calls[0]?.body?.cashSettlement, "T1");
    assert.equal(transport.calls[0]?.body?.cash, 12_500);
    assert.equal(transport.calls[0]?.body?.buyingPower, 25_000);
    assert.deepEqual(transport.calls[0]?.body?.deployment, {
      frequency: "OpenClose",
      openDelayMinutes: 15,
      closeLeadMinutes: 10,
    });
    assert.equal("id" in (transport.calls[0]?.body ?? {}), false);

    await book.backtest({
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      idempotencyKey: "bt-inline-v1",
      transport,
    });
    const inlinePortfolio = (
      (transport.calls[1]?.body?.backtests as JsonObject[])[0]
        ?.portfolio as JsonObject
    );
    assert.equal(inlinePortfolio.cashSettlement, "T1");
    assert.deepEqual(inlinePortfolio.deployment, {
      frequency: "OpenClose",
      openDelayMinutes: 15,
      closeLeadMinutes: 10,
    });
  });

  it("refuses hostile wire keys that would clobber prototype methods or getters", () => {
    const hostile = JSON.parse(
      JSON.stringify({
        portfolioId: "p-evil",
        name: "Hostile",
        strategies: [],
        toJSON: "clobbered",
        save: 123,
        deploy: null,
        undeploy: false,
        backtest: "evil",
        setStockEligibility: 0,
        authoredPolicy: "spoofed",
        prototype: { polluted: true },
        toString: "broken",
        legitExtra: "ok",
      }),
    ) as JsonObject;

    const handle = PortfolioHandle.from(hostile);

    assert.equal(typeof handle.toJSON, "function");
    assert.equal(typeof handle.save, "function");
    assert.equal(typeof handle.deploy, "function");
    assert.equal(typeof handle.undeploy, "function");
    assert.equal(typeof handle.backtest, "function");
    assert.equal(typeof handle.setStockEligibility, "function");
    assert.equal(typeof handle.toString, "function");
    assert.equal(handle.authoredPolicy, undefined);
    assert.equal("prototype" in handle.toJSON(), false);
    assert.equal("toJSON" in handle.toJSON(), false);
    assert.equal(handle.toJSON().legitExtra, "ok");
  });

  it("lazily resolves transport from environment under Node TS stripping", async () => {
    const originalFetch = globalThis.fetch;
    const savedKey = process.env.NEXUSTRADE_API_KEY;
    const savedUrl = process.env.NEXUSTRADE_API_BASE_URL;
    let capturedUrl = "";
    globalThis.fetch = (async (input: string | URL | Request) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({ portfolio: { portfolioId: "chat-env-1" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof globalThis.fetch;
    process.env.NEXUSTRADE_API_KEY = "sk-lazy-test";
    process.env.NEXUSTRADE_API_BASE_URL = "http://127.0.0.1:18080/api/v1";
    try {
      const book = portfolio("Lazy", []);
      await book.save({ idempotencyKey: "lazy-v1" });
      assert.equal(book.id, "chat-env-1");
      assert.equal(capturedUrl, "http://127.0.0.1:18080/api/v1/nexustrade/portfolios");
    } finally {
      globalThis.fetch = originalFetch;
      if (savedKey === undefined) delete process.env.NEXUSTRADE_API_KEY;
      else process.env.NEXUSTRADE_API_KEY = savedKey;
      if (savedUrl === undefined) delete process.env.NEXUSTRADE_API_BASE_URL;
      else process.env.NEXUSTRADE_API_BASE_URL = savedUrl;
    }
  });
});
