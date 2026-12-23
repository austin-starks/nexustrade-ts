/** Contract tests for the publishable NexusTrade JSON client. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HttpTransport,
  NexusTradeApiError,
  NexusTradeClient,
  NexusTradeWorkspaceSessionExpiredError,
  UnsupportedBacktestOptionError,
  encodePathSegment,
  waitForOperation,
  type JsonObject,
  type PortfolioEditOperation,
  type RequestOptions,
  type Transport,
} from "../src/client.ts";
import {
  always,
  backtest,
  buy,
  goodForDay,
  limitOrder,
  portfolio,
  stockAsset,
  strategy,
  unitPriceLimit,
} from "../src/generated/ntSdk.generated.ts";

interface RecordedCall {
  method: string;
  path: string;
  body: JsonObject | undefined;
  idempotencyKey: string | undefined;
}

class FakeTransport implements Transport {
  readonly calls: RecordedCall[] = [];
  private readonly responses: JsonObject[];

  constructor(responses: JsonObject[]) {
    this.responses = [...responses];
  }

  async request(
    method: string,
    path: string,
    options: RequestOptions = {}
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

describe("NexusTradeClient", () => {
  it("supports importing and exporting anonymous workspace sessions", () => {
    const sessions: string[] = [];
    const transport: Transport & {
      exportWorkspaceSession(): string;
      importWorkspaceSession(value: string): void;
    } = {
      async request(): Promise<JsonObject> {
        return {};
      },
      exportWorkspaceSession(): string {
        return sessions.at(-1) ?? "";
      },
      importWorkspaceSession(value: string): void {
        sessions.push(value);
      },
    };
    const client = new NexusTradeClient({ transport });

    client.importWorkspaceSession("ws-transfer");

    assert.equal(client.exportWorkspaceSession(), "ws-transfer");
  });

  it("create_portfolio uses stable JSON contract", async () => {
    const transport = new FakeTransport([
      { portfolio: { portfolioId: "p-1", portfolioName: "Book" } },
    ]);
    const client = new NexusTradeClient({ transport });

    const result = await client.createPortfolio(
      { name: "Book", strategies: [{ name: "s" }] },
      { idempotencyKey: "book-v1" }
    );

    assert.equal(result.portfolioId, "p-1");
    assert.deepEqual(transport.calls, [
      {
        method: "POST",
        path: "portfolios",
        body: { name: "Book", strategies: [{ name: "s" }] },
        idempotencyKey: "book-v1",
      },
    ]);
  });

  it("sends strategies and cadence in one finished authored patch", async () => {
    const transport = new FakeTransport([{ portfolio: { id: "p-9", name: "Combined" } }]);
    const client = new NexusTradeClient({ transport });
    const operations: PortfolioEditOperation[] = [{ type: "updatePortfolio", portfolio: {
      name: "Combined", strategies: [strategy("Entry", always(), buy(stockAsset("SPY"), 42, "dollars"))],
      deployment: { frequency: "Constant", intervalSeconds: 60 }, dividendPolicy: "reinvest",
    } }];
    await client.updatePortfolio("p-9", operations, { idempotencyKey: "combined-v1" });
    assert.equal(transport.calls.length, 1);
    assert.deepEqual(transport.calls[0].body, { operations });
    assert.equal(transport.calls[0].idempotencyKey, "combined-v1");
  });

  it("sends a typed replaceStrategy with its waiting Limit policy intact", async () => {
    const transport = new FakeTransport([
      { portfolio: { id: "p-9", name: "AAPL Income" } },
    ]);
    const client = new NexusTradeClient({ transport });
    const operations: PortfolioEditOperation[] = [
      {
        type: "replaceStrategy",
        targetStrategyId: "s-1",
        strategyObject: strategy(
          "Buy AAPL",
          always(),
          buy(stockAsset("AAPL"), 25, "percent of portfolio"),
          {
            orderExecution: limitOrder({
              price: unitPriceLimit(150),
              workingTime: goodForDay(),
            }),
          }
        ),
      },
    ];

    const edited = await client.updatePortfolio("p-9", operations, {
      idempotencyKey: "limit-v1",
    });

    assert.equal(edited.id, "p-9");
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].path, "portfolios/p-9/operations");
    const sent = (
      transport.calls[0].body as unknown as {
        operations: Array<{
          type: string;
          targetStrategyId: string;
          strategyObject: { name: string; orderExecution: JsonObject };
        }>;
      }
    ).operations;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "replaceStrategy");
    assert.equal(sent[0].targetStrategyId, "s-1");
    assert.equal(sent[0].strategyObject.name, "Buy AAPL");
    assert.deepEqual(sent[0].strategyObject.orderExecution, {
      type: "Limit",
      price: { type: "UnitPrice", amount: 150 },
      workingTime: { type: "Day" },
    });
  });

  it("supports deterministic edit, public fork, and systematic sweep contracts", async () => {
    const transport = new FakeTransport([
      { portfolio: { id: "p-1", name: "Renamed" } },
      { portfolio: { id: "p-2", name: "Forked" } },
      { operation: { id: "sweep-1", kind: "optimization", status: "running" } },
      { operation: { id: "sweep-1", kind: "optimization", status: "completed" } },
    ]);
    const client = new NexusTradeClient({ transport });

    const edited = await client.updatePortfolio(
      "p-1",
      [{ type: "rename", name: "Renamed" }],
      { idempotencyKey: "edit-v1" }
    );
    const forked = await client.forkPublicPortfolio("shared-1", {
      idempotencyKey: "fork-v1",
      name: "Forked",
    });
    const sweep = await client.createSystematicSweep(
      {
        tool: "optimize_portfolio",
        portfolio: { name: "Book", strategies: [{}] },
        args: { genes: [{ scope: "Action", field: "TakeProfitPct", values: [1, 2] }] },
      },
      { idempotencyKey: "sweep-v1" }
    );
    const completed = await client.getSystematicSweep("sweep-1");

    assert.equal(edited.id, "p-1");
    assert.equal(forked.id, "p-2");
    assert.equal(sweep.id, "sweep-1");
    assert.equal(completed.status, "completed");
    assert.deepEqual(transport.calls, [
      {
        method: "POST",
        path: "portfolios/p-1/operations",
        body: { operations: [{ type: "rename", name: "Renamed" }] },
        idempotencyKey: "edit-v1",
      },
      {
        method: "POST",
        path: "shared-portfolios/shared-1/fork",
        body: { target: "new", mode: "replace", name: "Forked" },
        idempotencyKey: "fork-v1",
      },
      {
        method: "POST",
        path: "sweeps",
        body: {
          portfolio: { name: "Book", strategies: [{}] },
          args: {
            genes: [
              { scope: "Action", field: "TakeProfitPct", values: [1, 2] },
            ],
          },
        },
        idempotencyKey: "sweep-v1",
      },
      {
        method: "GET",
        path: "sweeps/sweep-1",
        body: undefined,
        idempotencyKey: undefined,
      },
    ]);
  });

  it("backtest batch returns operation handles", async () => {
    const transport = new FakeTransport([
      { operations: [{ id: "bt-1", kind: "backtest", status: "running" }] },
    ]);
    const client = new NexusTradeClient({ transport });

    const operations = await client.createBacktests(
      [
        {
          portfolio: { name: "Book" },
          startDate: "2024-01-01",
          endDate: "2024-12-31",
        },
      ],
      { idempotencyKey: "bt-v1" }
    );

    assert.equal(operations[0].id, "bt-1");
    assert.equal(transport.calls[0].path, "backtests/batch");
  });

  it("normalizes a generated backtest handle without raw wire JSON", async () => {
    const transport = new FakeTransport([
      { operations: [{ id: "bt-1", kind: "backtest", status: "running" }] },
    ]);
    const client = new NexusTradeClient({ transport });

    const operation = await client.createBacktest(
      {
        tool: "backtest_portfolio",
        portfolio: { name: "Book", strategies: [{ name: "s" }] },
        args: {
          start_date: "2024-01-01",
          end_date: "2024-12-31",
          baseline_symbol: "QQQ",
          initial_value: 25_000,
        },
      },
      { idempotencyKey: "bt-generated-v1" }
    );

    assert.equal(operation.id, "bt-1");
    assert.deepEqual(transport.calls[0].body, {
      backtests: [
        {
          portfolio: { name: "Book", strategies: [{ name: "s" }] },
          startDate: "2024-01-01",
          endDate: "2024-12-31",
          baseline: "QQQ",
          initialValue: 25_000,
        },
      ],
    });
  });

  it("maps a generated baseline_asset to the wire baselineAsset", async () => {
    const transport = new FakeTransport([
      { operations: [{ id: "bt-2", kind: "backtest", status: "running" }] },
    ]);
    const client = new NexusTradeClient({ transport });

    await client.createBacktest(
      {
        tool: "backtest_portfolio",
        portfolio: { name: "Book", strategies: [{ name: "s" }] },
        args: {
          start_date: "2024-01-01",
          end_date: "2024-12-31",
          baseline_asset: {
            type: "Cryptocurrency",
            symbol: "BTC-USD",
            name: "BTC-USD",
          },
        },
      },
      { idempotencyKey: "bt-baseline-asset-v1" }
    );

    assert.deepEqual(transport.calls[0].body, {
      backtests: [
        {
          portfolio: { name: "Book", strategies: [{ name: "s" }] },
          startDate: "2024-01-01",
          endDate: "2024-12-31",
          baselineAsset: {
            type: "Cryptocurrency",
            symbol: "BTC-USD",
            name: "BTC-USD",
          },
        },
      ],
    });
  });

  it("rejects non-backtest generated handles", async () => {
    const client = new NexusTradeClient({ transport: new FakeTransport([]) });

    await assert.rejects(
      () =>
        client.createBacktests(
          [{ tool: "optimize_portfolio", portfolio: {}, args: {} }],
          { idempotencyKey: "wrong-handle" }
        ),
      /backtest/
    );
  });

  it("job builders send portfolio and args without the internal tool name", async () => {
    const transport = new FakeTransport([
      { operation: { id: "opt-1", kind: "optimization", status: "running" } },
    ]);
    const client = new NexusTradeClient({ transport });

    const operation = await client.createOptimization(
      {
        tool: "optimize_portfolio",
        portfolio: { name: "Book" },
        args: { start_date: "2022-01-01" },
      },
      { idempotencyKey: "opt-v1" }
    );

    assert.equal(operation.id, "opt-1");
    assert.deepEqual(transport.calls[0].body, {
      portfolio: { name: "Book" },
      args: { start_date: "2022-01-01" },
    });
  });

  it("walk-forward and owner-scoped reads use public paths", async () => {
    const transport = new FakeTransport([
      { operation: { id: "wf-1", kind: "walk_forward", status: "running" } },
      {
        operation: {
          id: "wf-1",
          kind: "walk_forward",
          status: "completed",
          result: { studyId: "wf-1", status: "COMPLETE" },
        },
      },
      { operation: { id: "bt-1", kind: "backtest", status: "running" } },
    ]);
    const client = new NexusTradeClient({ transport });

    const created = await client.createWalkForward(
      {
        tool: "run_walk_forward_study",
        portfolio: { name: "Book" },
        args: { global_start_date: "2022-01-01" },
      },
      { idempotencyKey: "wf-v1" }
    );
    const completed = await client.getWalkForward("wf-1");
    const backtest = await client.getBacktest("bt-1");

    assert.equal(created.id, "wf-1");
    assert.equal(completed.status, "completed");
    assert.equal(backtest.id, "bt-1");
    assert.deepEqual(
      transport.calls.map((call) => call.path),
      ["walk-forward-studies", "walk-forward-studies/wf-1", "backtests/bt-1"]
    );
  });

  it("raises a stable error when the operation envelope is missing", async () => {
    const client = new NexusTradeClient({
      transport: new FakeTransport([{ notAnOperation: true }]),
    });

    await assert.rejects(
      () => client.getBacktest("bt-1"),
      (error: unknown) => {
        assert.ok(error instanceof NexusTradeApiError);
        assert.equal(error.code, "invalid_response");
        return true;
      }
    );
  });

  it("uses a fresh anonymous workspace instead of unrelated OpenAI credentials", () => {
    const saved = {
      key: process.env.NEXUSTRADE_API_KEY,
      url: process.env.NEXUSTRADE_API_BASE_URL,
    };
    delete process.env.NEXUSTRADE_API_KEY;
    delete process.env.NEXUSTRADE_API_BASE_URL;
    process.env.OPENAI_API_KEY = "sk-unrelated";
    try {
      const client = NexusTradeClient.fromEnvironment();
      assert.equal(client.exportWorkspaceSession(), undefined);
    } finally {
      delete process.env.OPENAI_API_KEY;
      if (saved.key !== undefined) process.env.NEXUSTRADE_API_KEY = saved.key;
      if (saved.url !== undefined) {
        process.env.NEXUSTRADE_API_BASE_URL = saved.url;
      }
    }
  });
});

class AlwaysRunningTransport implements Transport {
  callCount = 0;

  async request(): Promise<JsonObject> {
    this.callCount += 1;
    return { operation: { id: "bt-1", kind: "backtest", status: "running" } };
  }
}

describe("operation waiter", () => {
  it("times out without cancelling the job", async () => {
    // A timeout is a client-side give-up: the job keeps running, so the
    // message must not imply it was cancelled or should be resubmitted.
    const transport = new AlwaysRunningTransport();
    const client = new NexusTradeClient({ transport });

    await assert.rejects(
      () =>
        client.waitForBacktest("bt-1", {
          timeoutSeconds: 0.05,
          pollIntervalSeconds: 0,
        }),
      (error: unknown) => {
        assert.ok(error instanceof NexusTradeApiError);
        assert.equal(error.code, "operation_timeout");
        assert.match(error.message, /still running/);
        return true;
      }
    );
    assert.ok(transport.callCount > 0);
  });

  it("can return a failed envelope instead of rejecting", async () => {
    const transport = new FakeTransport([
      { operation: { id: "bt-1", status: "failed", error: { code: "x" } } },
    ]);
    const client = new NexusTradeClient({ transport });

    const operation = await client.waitForBacktest("bt-1", {
      pollIntervalSeconds: 0,
      raiseOnFailure: false,
    });

    assert.equal(operation.status, "failed");
  });

  it("backs off and respects the interval ceiling", async () => {
    const responses: JsonObject[] = Array.from({ length: 6 }, () => ({
      operation: { id: "bt-1", status: "running" },
    }));
    responses.push({ operation: { id: "bt-1", status: "completed" } });
    const client = new NexusTradeClient({
      transport: new FakeTransport(responses),
    });

    const started = Date.now();
    // 2 -> 3 -> 4.5 -> 6.75 -> 10.125 -> capped at 15 in real units; scaled
    // down by 1000x here so the sequence is observable without the wall clock.
    await client.waitForBacktest("bt-1", {
      pollIntervalSeconds: 0.002,
      maxPollIntervalSeconds: 0.01,
    });
    const elapsed = Date.now() - started;

    // 2+3+4.5+6.75+10+10 = ~36ms of scaled backoff; a flat interval would be 12ms.
    assert.ok(elapsed >= 25, `expected backoff growth, took ${elapsed}ms`);
  });

  it("does not swallow transport failures", async () => {
    // Reporting an outage as "still running" would hide it behind a timeout.
    const client = new NexusTradeClient({
      transport: {
        async request(): Promise<JsonObject> {
          throw new NexusTradeApiError(0, "transport_error", "dns");
        },
      },
    });

    await assert.rejects(
      () => client.waitForBacktest("bt-1", { pollIntervalSeconds: 0 }),
      (error: unknown) => {
        assert.ok(error instanceof NexusTradeApiError);
        assert.equal(error.code, "transport_error");
        return true;
      }
    );
  });

  it("rejects a non-positive timeout", async () => {
    const client = new NexusTradeClient({ transport: new FakeTransport([]) });
    await assert.rejects(
      () => client.waitForBacktest("bt-1", { timeoutSeconds: 0 }),
      /timeoutSeconds must be positive/
    );
  });

  it("recovers a transient poll by reading the same operation", async () => {
    const calls: string[] = [];
    const client = new NexusTradeClient({ transport: {
      async request(method, path): Promise<JsonObject> {
        calls.push(`${method} ${path}`);
        if (calls.length === 1) throw new NexusTradeApiError(503, "service_unavailable", "temporary");
        return { operation: { id: "bt-1", status: "completed" } };
      },
    } });
    const result = await client.waitForBacktest("bt-1", { pollIntervalSeconds: 0 });
    assert.equal(result.status, "completed");
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call === calls[0] && call.startsWith("GET ")));
  });

  it("does not retry authentication failures", async () => {
    let calls = 0;
    const client = new NexusTradeClient({ transport: {
      async request(): Promise<JsonObject> { calls++; throw new NexusTradeApiError(401, "invalid_token", "expired"); },
    } });
    await assert.rejects(() => client.waitForBacktest("bt-1"), (error: unknown) => {
      assert.ok(error instanceof NexusTradeApiError);
      assert.equal(error.operationId, "bt-1");
      return true;
    });
    assert.equal(calls, 1);
  });
});

class UploadingTransport extends FakeTransport {
  readonly uploads: {
    url: string;
    data: Uint8Array<ArrayBuffer>;
    contentType: string;
  }[] = [];

  async putBytes(
    url: string,
    data: Uint8Array<ArrayBuffer>,
    options: { contentType: string }
  ): Promise<void> {
    this.uploads.push({ url, data, contentType: options.contentType });
  }
}

function bigPoints(
  count: number
): { timestamp: string; value: number; ticker: string }[] {
  return Array.from({ length: count }, (_, index) => ({
    timestamp: `2024-04-${String((index % 28) + 1).padStart(2, "0")}`,
    value: index,
    ticker: `TCK${String(index).padStart(5, "0")}`,
  }));
}

describe("custom indicators", () => {
  it("uploads a large batch instead of inlining it", async () => {
    const points = bigPoints(20_000);
    const transport = new UploadingTransport([
      { indicator: { customIndicatorId: "ci-1", pointCount: 0 } },
      {
        ticket: {
          jobId: "job-1",
          uploadUrl: "https://storage.example/put",
          headers: { "Content-Type": "application/x-ndjson" },
        },
      },
      { operation: { id: "job-1", status: "queued" } },
      {
        operation: {
          id: "job-1",
          status: "completed",
          result: { acceptedRows: points.length },
        },
      },
      { indicator: { customIndicatorId: "ci-1", pointCount: points.length } },
    ]);
    const client = new NexusTradeClient({ transport });

    const result = await client.createCustomIndicator(
      { name: "Big", scope: "asset", points },
      { idempotencyKey: "big-v1" }
    );

    // The create request carries no points; they went to storage directly.
    assert.equal(transport.calls[0].body?.points, undefined);
    assert.deepEqual(
      transport.calls.map((call) => call.path),
      [
        "custom-indicators",
        "custom-indicators/ci-1/uploads",
        "custom-indicators/ci-1/uploads/job-1/complete",
        "custom-indicators/ci-1/uploads/job-1",
        "custom-indicators/ci-1",
      ]
    );
    assert.equal(transport.calls[1].body?.format, "jsonl");
    assert.equal(
      transport.calls[1].body?.sizeBytes,
      transport.uploads[0].data.length
    );
    // The server namespaces claims by operation, so reusing the key is safe
    // and cannot overrun its length limit.
    assert.equal(transport.calls[1].idempotencyKey, "big-v1");
    assert.equal(transport.uploads[0].url, "https://storage.example/put");
    assert.equal(transport.uploads[0].contentType, "application/x-ndjson");
    assert.equal(
      new TextDecoder().decode(transport.uploads[0].data).trimEnd().split("\n")
        .length,
      points.length
    );
    assert.equal(result.pointCount, points.length);
    assert.deepEqual(result.upload, {
      id: "job-1",
      status: "completed",
      result: { acceptedRows: points.length },
    });
  });

  it("resumes polling on a retry instead of resending the batch", async () => {
    // An upload interrupted after its PUT must be resumable. The replayed
    // ticket carries no uploadUrl because the bytes already landed; re-sending
    // them (or failing outright) would strand a caller whose only fault was a
    // poll timeout.
    const points = bigPoints(20_000);
    const transport = new UploadingTransport([
      { indicator: { customIndicatorId: "ci-1", pointCount: 0 } },
      // Replayed ticket: job known, nothing left to upload.
      { ticket: { jobId: "job-1", status: "validating" } },
      {
        operation: {
          id: "job-1",
          status: "completed",
          result: { acceptedRows: points.length },
        },
      },
      { indicator: { customIndicatorId: "ci-1", pointCount: points.length } },
    ]);
    const client = new NexusTradeClient({ transport });

    const result = await client.createCustomIndicator(
      { name: "Big", scope: "asset", points },
      { idempotencyKey: "big-v1" }
    );

    assert.deepEqual(transport.uploads, []);
    assert.deepEqual(
      transport.calls.map((call) => call.path),
      [
        "custom-indicators",
        "custom-indicators/ci-1/uploads",
        // No /complete — the first attempt already started validation.
        "custom-indicators/ci-1/uploads/job-1",
        "custom-indicators/ci-1",
      ]
    );
    assert.equal(result.pointCount, points.length);
  });

  it("raises rather than reporting success on a failed upload", async () => {
    const transport = new UploadingTransport([
      { indicator: { customIndicatorId: "ci-1" } },
      {
        ticket: {
          jobId: "job-1",
          uploadUrl: "https://storage.example/put",
          headers: { "Content-Type": "application/x-ndjson" },
        },
      },
      { operation: { id: "job-1", status: "queued" } },
      {
        operation: {
          id: "job-1",
          status: "failed",
          error: {
            code: "custom_indicator_upload_failed",
            message: "row 4: Invalid datetime",
          },
        },
      },
    ]);
    const client = new NexusTradeClient({ transport });

    await assert.rejects(
      () =>
        client.createCustomIndicator(
          { name: "Big", scope: "asset", points: bigPoints(20_000) },
          { idempotencyKey: "big-v1" }
        ),
      (error: unknown) => {
        assert.ok(error instanceof NexusTradeApiError);
        assert.equal(error.code, "custom_indicator_upload_failed");
        return true;
      }
    );
  });

  it("needs an upload-capable transport for a large batch", async () => {
    const transport = new FakeTransport([
      { indicator: { customIndicatorId: "ci-1" } },
    ]);
    const client = new NexusTradeClient({ transport });

    await assert.rejects(
      () =>
        client.createCustomIndicator(
          { name: "Big", points: bigPoints(20_000) },
          { idempotencyKey: "big-v1" }
        ),
      (error: unknown) => {
        assert.ok(error instanceof NexusTradeApiError);
        assert.equal(error.code, "unsupported_transport");
        return true;
      }
    );
  });

  it("serializes Date points as ISO strings", async () => {
    const transport = new FakeTransport([
      { indicator: { customIndicatorId: "ci-1" } },
    ]);
    const client = new NexusTradeClient({ transport });

    await client.createCustomIndicator(
      {
        name: "Dated",
        points: [{ timestamp: new Date("2024-04-01T00:00:00.000Z"), value: 3 }],
      },
      { idempotencyKey: "dated-v1" }
    );

    assert.deepEqual(transport.calls[0].body?.points, [
      { timestamp: "2024-04-01T00:00:00.000Z", value: 3 },
    ]);
  });

  it("materializes same-day observation availability", async () => {
    const transport = new FakeTransport([
      { indicator: { customIndicatorId: "ci-1" } },
    ]);
    const client = new NexusTradeClient({ transport });

    await client.createCustomIndicator(
      {
        name: "Observed",
        pointKind: "observation",
        points: [
          {
            timestamp: "2024-04-05",
            availableAt: "2024-04-05",
            value: 3,
          },
        ],
      },
      { idempotencyKey: "observed-v1" }
    );

    assert.equal(transport.calls[0].body?.pointKind, "observation");
    assert.deepEqual(transport.calls[0].body?.points, [
      {
        timestamp: "2024-04-05",
        availableAt: "2024-04-05T00:00:00.000Z",
        value: 3,
      },
    ]);
  });

  it("uses the same observation availability contract for large uploads", async () => {
    const points = Array.from({ length: 20_000 }, (_, index) => ({
      timestamp: `2024-04-${String((index % 28) + 1).padStart(2, "0")}`,
      availableAt: `2024-04-${String((index % 28) + 1).padStart(2, "0")}`,
      value: index,
      ticker: `TCK${String(index).padStart(5, "0")}`,
    }));
    const transport = new UploadingTransport([
      { indicator: { customIndicatorId: "ci-1", pointCount: 0 } },
      {
        ticket: {
          jobId: "job-1",
          uploadUrl: "https://storage.example/put",
          headers: { "Content-Type": "application/x-ndjson" },
        },
      },
      { operation: { id: "job-1", status: "queued" } },
      {
        operation: {
          id: "job-1",
          status: "completed",
          result: { acceptedRows: points.length },
        },
      },
      { indicator: { customIndicatorId: "ci-1", pointCount: points.length } },
    ]);
    const client = new NexusTradeClient({ transport });

    await client.createCustomIndicator(
      { name: "Observed big", scope: "asset", pointKind: "observation", points },
      { idempotencyKey: "observed-big-v1" }
    );

    const firstRow = JSON.parse(
      new TextDecoder().decode(transport.uploads[0].data).split("\n")[0]
    ) as Record<string, unknown>;
    assert.equal(firstRow.availableAt, "2024-04-01T00:00:00.000Z");
    assert.equal(transport.calls[0].body?.pointKind, "observation");
  });

  it("derives period availability from a full UTC timestamp", async () => {
    const transport = new FakeTransport([
      { indicator: { customIndicatorId: "ci-1" } },
    ]);
    const client = new NexusTradeClient({ transport });

    await client.createCustomIndicator(
      {
        name: "Daily close",
        pointKind: "period_aggregate",
        aggregatePeriod: "1d",
        points: [{ timestamp: "2024-04-05T00:00:00Z", value: 3 }],
      },
      { idempotencyKey: "daily-close-v1" }
    );

    const points = transport.calls[0].body?.points as Array<
      Record<string, unknown>
    >;
    assert.equal(points[0].availableAt, "2024-04-06T00:00:00.000Z");
  });

  it("makes a 1min bar available at its close and refuses earlier availability", async () => {
    const transport = new FakeTransport([
      { indicator: { customIndicatorId: "ci-1" } },
    ]);
    const client = new NexusTradeClient({ transport });

    await client.createCustomIndicator(
      {
        name: "SPY 1m state",
        pointKind: "period_aggregate",
        aggregatePeriod: "1min",
        points: [
          { timestamp: "2026-09-21T09:30:00-04:00", value: 1, ticker: "SPY" },
          { timestamp: "2026-09-21T13:31:00Z", value: -1, ticker: "SPY" },
        ],
      },
      { idempotencyKey: "spy-1m-v1" }
    );
    const points = transport.calls[0].body?.points as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      points.map((point) => point.availableAt),
      ["2026-09-21T13:31:00.000Z", "2026-09-21T13:32:00.000Z"]
    );

    for (const bad of [
      { timestamp: "2026-09-21", value: 1 },
      { timestamp: "2026-09-21T13:30:15Z", value: 1 },
      { timestamp: "2026-09-21T13:30:00Z", availableAt: "2026-09-20", value: 1 },
    ]) {
      await assert.rejects(
        client.createCustomIndicator({
          name: "bad",
          pointKind: "period_aggregate",
          aggregatePeriod: "1min",
          points: [bad],
        }, { idempotencyKey: "bad-1m" }),
        /1min/
      );
    }
  });

  it("passes the archive filter when listing", async () => {
    const transport = new FakeTransport([
      { indicators: [{ customIndicatorId: "ci-1" }] },
    ]);
    const client = new NexusTradeClient({ transport });

    const indicators = await client.listCustomIndicators({
      includeArchived: true,
    });

    assert.equal(
      transport.calls[0].path,
      "custom-indicators?includeArchived=true"
    );
    assert.deepEqual(indicators, [{ customIndicatorId: "ci-1" }]);
  });

  it("replaces, archives, and restores through the public lifecycle", async () => {
    const transport = new FakeTransport([
      { indicator: { customIndicatorId: "ci-1", dataVersion: 2 } },
      { archive: { customIndicatorId: "ci-1", forksPaused: 0 } },
      { indicator: { customIndicatorId: "ci-1", status: "active" } },
    ]);
    const client = new NexusTradeClient({ transport });

    await client.replaceCustomIndicatorPoints(
      "ci-1",
      [{ timestamp: "2024-04-01", value: 3 }],
      { idempotencyKey: "replace-v2", allowShrink: true }
    );
    await client.archiveCustomIndicator("ci-1", { confirm: true });
    await client.restoreCustomIndicator("ci-1");

    assert.deepEqual(transport.calls, [
      {
        method: "PUT",
        path: "custom-indicators/ci-1/points",
        body: {
          points: [{ timestamp: "2024-04-01", value: 3 }],
          allowShrink: true,
        },
        idempotencyKey: "replace-v2",
      },
      {
        method: "DELETE",
        path: "custom-indicators/ci-1",
        body: { confirm: true },
        idempotencyKey: undefined,
      },
      {
        method: "POST",
        path: "custom-indicators/ci-1/restore",
        body: {},
        idempotencyKey: undefined,
      },
    ]);
  });

  it("uses replace upload mode for a large full-series replacement", async () => {
    const points = bigPoints(20_000);
    const transport = new UploadingTransport([
      {
        ticket: {
          jobId: "job-replace",
          uploadUrl: "https://storage.example/replace",
          headers: { "Content-Type": "application/x-ndjson" },
        },
      },
      { operation: { id: "job-replace", status: "queued" } },
      { operation: { id: "job-replace", status: "completed" } },
      { indicator: { customIndicatorId: "ci-1", pointCount: points.length } },
    ]);
    const client = new NexusTradeClient({ transport });

    await client.replaceCustomIndicatorPoints("ci-1", points, {
      idempotencyKey: "replace-large-v1",
      allowShrink: true,
    });

    assert.deepEqual(transport.calls[0].body, {
      fileName: "ci-1-points.jsonl",
      format: "jsonl",
      sizeBytes: transport.uploads[0].data.length,
      mode: "replace",
      allowShrink: true,
    });
  });

  it("materializes period_aggregate availability into JSONL for large append and replace uploads without sending dead upload ticket fields", async () => {
    const quarterPoints = Array.from({ length: 20_000 }, (_, index) => ({
      timestamp: "2024-04-01T00:00:00Z",
      value: index,
      ticker: `TCK${String(index).padStart(5, "0")}`,
    }));
    const appendTransport = new UploadingTransport([
      {
        ticket: {
          jobId: "job-append-pk",
          uploadUrl: "https://storage.example/append-pk",
          headers: { "Content-Type": "application/x-ndjson" },
        },
      },
      { operation: { id: "job-append-pk", status: "queued" } },
      { operation: { id: "job-append-pk", status: "completed" } },
      { indicator: { customIndicatorId: "ci-1", pointCount: quarterPoints.length } },
    ]);
    const appendClient = new NexusTradeClient({ transport: appendTransport });
    await appendClient.appendCustomIndicatorPoints("ci-1", quarterPoints, {
      idempotencyKey: "append-pk-v1",
      pointKind: "period_aggregate",
      aggregatePeriod: "1q",
    });
    const firstAppendRow = JSON.parse(
      new TextDecoder().decode(appendTransport.uploads[0].data).split("\n")[0]
    ) as JsonObject;
    assert.equal(firstAppendRow.availableAt, "2024-07-01T00:00:00.000Z");
    assert.equal("pointKind" in (appendTransport.calls[0].body ?? {}), false);
    assert.equal(
      "aggregatePeriod" in (appendTransport.calls[0].body ?? {}),
      false
    );

    const dailyPoints = Array.from({ length: 20_000 }, (_, index) => ({
      timestamp: `2024-04-${String((index % 28) + 1).padStart(2, "0")}T00:00:00Z`,
      value: index,
      ticker: `TCK${String(index).padStart(5, "0")}`,
    }));
    const replaceTransport = new UploadingTransport([
      {
        ticket: {
          jobId: "job-replace-pk",
          uploadUrl: "https://storage.example/replace-pk",
          headers: { "Content-Type": "application/x-ndjson" },
        },
      },
      { operation: { id: "job-replace-pk", status: "queued" } },
      { operation: { id: "job-replace-pk", status: "completed" } },
      { indicator: { customIndicatorId: "ci-1", pointCount: dailyPoints.length } },
    ]);
    const replaceClient = new NexusTradeClient({ transport: replaceTransport });
    await replaceClient.replaceCustomIndicatorPoints("ci-1", dailyPoints, {
      idempotencyKey: "replace-pk-v1",
      allowShrink: true,
      pointKind: "period_aggregate",
      aggregatePeriod: "1d",
    });
    const firstReplaceRow = JSON.parse(
      new TextDecoder().decode(replaceTransport.uploads[0].data).split("\n")[0]
    ) as JsonObject;
    assert.equal(firstReplaceRow.availableAt, "2024-04-02T00:00:00.000Z");
    assert.equal("pointKind" in (replaceTransport.calls[0].body ?? {}), false);
    assert.equal(
      "aggregatePeriod" in (replaceTransport.calls[0].body ?? {}),
      false
    );
    assert.equal(replaceTransport.calls[0].body?.mode, "replace");
  });
});

describe("Wave 2 SDK hardening regressions", () => {
  it("refuses previewOnly, forceNewRun, and unrecognized builder args instead of silently launching a backtest", async () => {
    const transport = new FakeTransport([]);
    const client = new NexusTradeClient({ transport });
    const book = portfolio("Book", [
      strategy("Buy", always(), buy(stockAsset("SPY"), 100)),
    ]);

    await assert.rejects(
      () =>
        client.createBacktest(
          backtest(book, {
            startDate: "2024-01-01",
            endDate: "2024-12-31",
            previewOnly: true,
          }),
          { idempotencyKey: "bt-preview" }
        ),
      (err) =>
        err instanceof UnsupportedBacktestOptionError &&
        err.unsupportedOptions.includes("preview_only")
    );
    await assert.rejects(
      () =>
        client.createBacktest(
          backtest(book, {
            startDate: "2024-01-01",
            endDate: "2024-12-31",
            forceNewRun: true,
          }),
          { idempotencyKey: "bt-force" }
        ),
      (err) =>
        err instanceof UnsupportedBacktestOptionError &&
        err.unsupportedOptions.includes("force_new_run")
    );
    await assert.rejects(
      () =>
        client.createBacktest(
          {
            tool: "backtest_portfolio",
            portfolio: book.toJSON(),
            args: {
              start_date: "2024-01-01",
              end_date: "2024-12-31",
              future_unforwarded_flag: true,
            },
          },
          { idempotencyKey: "bt-unrecognized" }
        ),
      (err) =>
        err instanceof UnsupportedBacktestOptionError &&
        err.unsupportedOptions.includes("future_unforwarded_flag")
    );
    await assert.rejects(
      () =>
        client.createBacktest(
          {
            portfolioId: "p-1",
            startDate: "2024-01-01",
            endDate: "2024-12-31",
            previewOnly: true,
          },
          { idempotencyKey: "bt-raw-preview" }
        ),
      UnsupportedBacktestOptionError
    );
    assert.equal(transport.calls.length, 0);
  });

  it("forwards dividendPolicy and serializes PortfolioHandle cleanly in createBacktest", async () => {
    const transport = new FakeTransport([
      { operations: [{ id: "bt-div-1", kind: "backtest", status: "queued" }] },
    ]);
    const client = new NexusTradeClient({ transport });
    const book = portfolio(
      "DivBook",
      [strategy("Buy", always(), buy(stockAsset("SPY"), 100))],
      {
        cashSettlement: "T1",
        deployment: { frequency: "OpenClose" },
      }
    );

    await client.createBacktest(
      backtest(book, {
        startDate: "2024-01-01",
        endDate: "2024-12-31",
        dividendPolicy: "reinvest",
      }),
      { idempotencyKey: "bt-div-v1" }
    );

    const submitted = (transport.calls[0].body?.backtests as JsonObject[])[0];
    assert.equal(submitted.dividendPolicy, "reinvest");
    const submittedPortfolio = submitted.portfolio as JsonObject;
    assert.equal("id" in submittedPortfolio, false);
    assert.equal(submittedPortfolio.cashSettlement, "T1");
    assert.deepEqual(submittedPortfolio.deployment, { frequency: "OpenClose" });
  });

  it("preserves NexusTradeWorkspaceSessionExpiredError and avoids doubled code prefix in waitForOperation", async () => {
    await assert.rejects(
      () =>
        waitForOperation(
          async () => {
            throw new NexusTradeWorkspaceSessionExpiredError(
              401,
              "session expired"
            );
          },
          "op-expired",
          { timeoutSeconds: 1, pollIntervalSeconds: 0 }
        ),
      (err) =>
        err instanceof NexusTradeWorkspaceSessionExpiredError &&
        err.operationId === "op-expired" &&
        err.message === "workspace_session_expired: session expired"
    );

    await assert.rejects(
      () =>
        waitForOperation(
          async () => {
            throw new NexusTradeApiError(403, "forbidden", "no access");
          },
          "op-403",
          { timeoutSeconds: 1, pollIntervalSeconds: 0 }
        ),
      (err) =>
        err instanceof NexusTradeApiError &&
        err.operationId === "op-403" &&
        err.message === "forbidden: no access"
    );
  });

  it("rejects raw and percent-encoded dot traversal segments while allowing legitimate opaque IDs", async () => {
    for (const bad of ["", ".", ".."]) {
      assert.throws(() => encodePathSegment(bad), /Invalid path segment/);
    }
    const transport = new HttpTransport({
      apiKey: "sk-test",
      baseUrl: "https://api.example/api/v1",
    });
    for (const badPath of [
      "portfolios/../secret",
      "portfolios/%2e/admin",
      "portfolios/%2e%2e/admin",
      "portfolios/%2E%2E/admin",
      "portfolios/.%2e/admin",
      "portfolios/%2e./admin",
    ]) {
      await assert.rejects(
        () => transport.request("GET", badPath),
        /traversal segments/
      );
    }
    for (const badPublicPath of [
      "political-disclosures/./trades",
      "political-disclosures/%2E%2E/secret",
      "political-disclosures/%2e%2e/secret",
    ]) {
      await assert.rejects(
        () => transport.getPublicApi(badPublicPath),
        /traversal segments/
      );
    }

    // Legitimate opaque IDs (including double-encoded literal "%2e%2e" -> "%252e%252e"
    // and dotted IDs like "p.123") are allowed.
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof globalThis.fetch;
    try {
      await transport.request("GET", `portfolios/${encodePathSegment("%2e%2e")}`);
      await transport.request("GET", `portfolios/${encodePathSegment("p.123")}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.deepEqual(requestedUrls, [
      "https://api.example/api/v1/nexustrade/portfolios/%252e%252e",
      "https://api.example/api/v1/nexustrade/portfolios/p.123",
    ]);
  });

  it("validates timeoutSeconds and pollIntervalSeconds in connectBrokerage", async () => {
    const transport = new FakeTransport([
      { brokerage: { connected: false, connectUrl: "https://nexustrade.io/connect" } },
      { brokerage: { connected: false, connectUrl: "https://nexustrade.io/connect" } },
      { brokerage: { connected: false, connectUrl: "https://nexustrade.io/connect" } },
      { brokerage: { connected: false, connectUrl: "https://nexustrade.io/connect" } },
    ]);
    const client = new NexusTradeClient({ transport });
    await assert.rejects(
      () =>
        client.connectBrokerage("alpaca", {
          wait: true,
          timeoutSeconds: Number.NaN,
        }),
      /timeoutSeconds must be positive/
    );
    await assert.rejects(
      () =>
        client.connectBrokerage("alpaca", {
          wait: true,
          timeoutSeconds: Number.POSITIVE_INFINITY,
        }),
      /timeoutSeconds must be positive/
    );
    await assert.rejects(
      () =>
        client.connectBrokerage("alpaca", {
          wait: true,
          timeoutSeconds: 0,
        }),
      /timeoutSeconds must be positive/
    );
    await assert.rejects(
      () =>
        client.connectBrokerage("alpaca", {
          wait: true,
          timeoutSeconds: 5,
          pollIntervalSeconds: Number.NaN,
        }),
      /pollIntervalSeconds must not be negative/
    );
  });
});

it("keeps Hyperliquid observation clocks separate and keys signal creation", async () => {
  const indicator = { customIndicatorId: "ci-1" };
  const transport = new FakeTransport([{ wallets: [] }, { fills: [] }, { indicator }]);
  const client = new NexusTradeClient({ transport });
  const wallet = "0x" + "a".repeat(40);
  await client.researchHyperliquid({ dataset: "tracked", coin: "BTC", asOf: 1000 });
  const page = {
    dataset: "research", coin: "BTC", through: 86399999, view: "fills",
    wallet, manifestSha256: "b".repeat(64), offset: 0,
  } as const;
  await client.researchHyperliquid(page);
  const recipe = {
    name: "Flow", coin: "BTC", wallets: [wallet], metric: "netFlow", windowMinutes: 10,
  } as const;
  const result = await client.createHyperliquidIndicator(recipe, { idempotencyKey: "flow-1" });
  assert.deepEqual(transport.calls[0]?.body, { dataset: "tracked", coin: "BTC", asOf: 1000 });
  assert.equal(transport.calls[1]?.path, "hyperliquid/research");
  assert.deepEqual(transport.calls[1]?.body, page);
  assert.deepEqual(transport.calls[2], {
    method: "POST", path: "custom-indicators/hyperliquid", body: recipe, idempotencyKey: "flow-1",
  });
  assert.deepEqual(result, indicator);
});

it("continues a pinned Hyperliquid ranking without requesting fills", async () => {
  const transport = new FakeTransport([{ wallets: [] }]);
  const client = new NexusTradeClient({ transport });
  const page = {
    dataset: "research", coin: "BTC", through: 86399999, view: "wallets",
    manifestSha256: "b".repeat(64), offset: 50,
  } as const;
  await client.researchHyperliquid(page);
  assert.deepEqual(transport.calls[0]?.body, page);
});

it("keeps ranking filters and the revision on retrospective wallet pages", async () => {
  const transport = new FakeTransport([{ wallets: [] }]);
  const client = new NexusTradeClient({ transport });
  const page = {
    dataset: "research", coin: "BTC", days: 90, through: 86399999999,
    ranking: "volume", minFills: 250, minActiveDays: 18,
    manifestSha256: "b".repeat(64), offset: 50,
  } as const;
  await client.researchHyperliquid(page);
  assert.deepEqual(transport.calls[0]?.body, page);
});
