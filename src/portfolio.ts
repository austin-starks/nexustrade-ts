/**
 * PortfolioHandle — one object you author, save, deploy, fetch, and backtest.
 *
 * Keeps the generated `Portfolio` interface as the shape; this class adds
 * lifecycle methods. `toJSON()` omits `id` so request bodies never leak
 * `"id": null`.
 *
 * Holds a `Transport` (same pattern as `AgentRun`) so the generated builder can
 * import this module without a cycle through `client.ts`.
 */

import {
  NexusTradeApiError,
  NO_HTTP_STATUS,
  encodePathSegment,
  type JsonObject,
  type JsonValue,
  type Transport,
} from "./client.ts";
import type {
  AuthoredDeploymentTiming,
  AuthoredPortfolioPolicy,
  AuthoredStockEligibility,
  DividendPolicy,
  Portfolio,
  Strategy,
} from "./generated/ntSdk.generated.js";

export type PortfolioType = "paper" | "live" | "chat";

export type DeployOutcome =
  | "minted"
  | "reactivated"
  | "already_active"
  | "seed_recovered";

export interface DeployResult {
  /** Real paper/live id — different from the draft id set by `save()`. */
  portfolioId: string;
  chatPortfolioId?: string;
  name: string;
  outcome: DeployOutcome | string;
  deploymentType?: string;
}

export interface PortfolioListResult {
  portfolios: PortfolioHandle[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  scopes?: JsonObject;
}

export interface PortfolioHandleOptions {
  id?: string | null;
  transport?: Transport;
}

export interface ReadonlyPortfolioPolicy {
  readonly schemaVersion: 2;
  readonly revision: number;
  readonly stockEligibility: {
    readonly minimumMarketCapUsd: number;
    readonly maximumMarketCapUsd: number | null;
    readonly industryFilter: {
      readonly mode: "ALL" | "INCLUDE_ONLY";
      readonly match: "ANY" | "ALL";
      readonly industries: readonly string[];
    };
    /** INCLUDE keeps names with no known market cap (ETFs, unsized filers); the politician copy bots use it. */
    readonly missingMarketCapBehavior: "EXCLUDE" | "INCLUDE";
    /** ONE_PER_COMPANY keeps one share class per company in a selection; ALL_CLASSES allows pairs such as GOOG/GOOGL. */
    readonly shareClassBehavior: "ONE_PER_COMPANY" | "ALL_CLASSES";
    readonly missingIndustryBehavior: "EXCLUDE_WHEN_FILTER_SET";
    readonly appliesTo: "DYNAMIC_STOCK_UNIVERSES";
  };
  readonly automatedApproval: {
    readonly enabled: boolean;
    readonly maxAutomatedTradesPerDay: number;
    readonly countingUnit: "TRADE_ACTION";
    readonly dailyWindow: "AMERICA_NEW_YORK_CALENDAR_DAY";
  };
  readonly updatedAt?: string;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAuthoredDeploymentTiming(
  value: JsonValue | undefined,
): AuthoredDeploymentTiming | undefined {
  if (
    !isJsonObject(value) ||
    (value.frequency !== "Constant" && value.frequency !== "OpenClose")
  ) {
    return undefined;
  }
  const result: AuthoredDeploymentTiming = { frequency: value.frequency };
  Object.assign(result, value);
  return result;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isReadonlyPortfolioPolicy(
  value: unknown,
): value is ReadonlyPortfolioPolicy {
  if (!isJsonObject(value) || value.schemaVersion !== 2) return false;
  const stock = value.stockEligibility;
  const automation = value.automatedApproval;
  if (!isJsonObject(stock) || !isJsonObject(automation)) return false;
  const industry = stock.industryFilter;
  return (
    typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    typeof stock.minimumMarketCapUsd === "number" &&
    Number.isSafeInteger(stock.minimumMarketCapUsd) &&
    stock.minimumMarketCapUsd >= 0 &&
    (stock.maximumMarketCapUsd === null ||
      (typeof stock.maximumMarketCapUsd === "number" &&
        Number.isSafeInteger(stock.maximumMarketCapUsd) &&
        stock.maximumMarketCapUsd >= stock.minimumMarketCapUsd)) &&
    isJsonObject(industry) &&
    (industry.mode === "ALL" || industry.mode === "INCLUDE_ONLY") &&
    (industry.match === "ANY" || industry.match === "ALL") &&
    isStringArray(industry.industries) &&
    (stock.missingMarketCapBehavior === "EXCLUDE" ||
      stock.missingMarketCapBehavior === "INCLUDE") &&
    (stock.shareClassBehavior === "ONE_PER_COMPANY" ||
      stock.shareClassBehavior === "ALL_CLASSES") &&
    stock.missingIndustryBehavior === "EXCLUDE_WHEN_FILTER_SET" &&
    stock.appliesTo === "DYNAMIC_STOCK_UNIVERSES" &&
    typeof automation.enabled === "boolean" &&
    typeof automation.maxAutomatedTradesPerDay === "number" &&
    Number.isSafeInteger(automation.maxAutomatedTradesPerDay) &&
    automation.maxAutomatedTradesPerDay >= 1 &&
    automation.maxAutomatedTradesPerDay <= 25 &&
    automation.countingUnit === "TRADE_ACTION" &&
    automation.dailyWindow === "AMERICA_NEW_YORK_CALENDAR_DAY" &&
    (value.updatedAt === undefined || typeof value.updatedAt === "string")
  );
}

const AUTOMATION_POLICY_KEYS = ["automatedApproval", "automationAcknowledged"];

/**
 * An authored policy carries stock eligibility and nothing else. Automated
 * trading is enabled only by the owner in the NexusTrade UI, so a policy that
 * names it is refused here rather than sent.
 */
function parseAuthoredPolicy(value: JsonObject): AuthoredPortfolioPolicy {
  if (AUTOMATION_POLICY_KEYS.some((key) => key in value)) {
    throw new TypeError(
      "Automated trading can only be changed by the portfolio owner in the NexusTrade UI; " +
        "an authored policy may set only stockEligibility.",
    );
  }
  const unknownKeys = Object.keys(value).filter((key) => key !== "stockEligibility");
  if (unknownKeys.length || !isJsonObject(value.stockEligibility)) {
    throw new TypeError(
      "An authored policy must be { stockEligibility: {...} } and nothing else.",
    );
  }
  return { stockEligibility: value.stockEligibility as AuthoredStockEligibility };
}

/** The authorable fields of a fetched policy's eligibility, for a copy. */
function authorableEligibility(
  stock: ReadonlyPortfolioPolicy["stockEligibility"],
): AuthoredStockEligibility {
  return {
    minimumMarketCapUsd: stock.minimumMarketCapUsd,
    maximumMarketCapUsd: stock.maximumMarketCapUsd,
    industryFilter: {
      mode: stock.industryFilter.mode,
      match: stock.industryFilter.match,
      industries: [...stock.industryFilter.industries],
    },
    missingMarketCapBehavior: stock.missingMarketCapBehavior,
    shareClassBehavior: stock.shareClassBehavior,
  };
}

const KNOWN_PORTFOLIO_KEYS = new Set<string>([
  "id",
  "portfolioId",
  "name",
  "initialValue",
  "cash",
  "buyingPower",
  "strategies",
  "main",
  "supportsFractionalShares",
  "supportsCrypto",
  "alertsEnabled",
  "dividendPolicy",
  "cashSettlement",
  "deployment",
  "type",
  "isActive",
  "strategyNames",
  "createdAt",
  "updatedAt",
  "brokerage",
  "policy",
]);

/** Runtime portfolio object. Implements the generated `Portfolio` shape. */
export class PortfolioHandle implements Portfolio {
  name: string;
  initialValue?: number;
  cash?: number;
  buyingPower?: number;
  strategies: Strategy[];
  main?: boolean;
  supportsFractionalShares?: boolean;
  supportsCrypto?: boolean;
  alertsEnabled?: boolean;
  /** "cash" (the default when omitted) or "reinvest". */
  dividendPolicy?: DividendPolicy;
  /** Cash-only T+1 proceeds. */
  cashSettlement?: Portfolio["cashSettlement"];
  deployment?: AuthoredDeploymentTiming;

  /** Chat draft id after `save()`, or fetched portfolio id. Not serialized. */
  id: string | null = null;

  /** Present on list/get summaries: paper | live | chat. */
  type?: PortfolioType;
  isActive?: boolean;
  strategyNames?: string[];
  createdAt?: string;
  updatedAt?: string;
  brokerage?: string;
  /** Server snapshot of a fetched portfolio. Only its stock eligibility is ever sent back. */
  #policy?: ReadonlyPortfolioPolicy;
  #authoredPolicy?: AuthoredPortfolioPolicy;

  get policy(): ReadonlyPortfolioPolicy | undefined {
    return this.#policy;
  }

  /** Stock eligibility this handle will submit; automated trading is never submitted. */
  get authoredPolicy(): AuthoredPortfolioPolicy | undefined {
    if (this.#authoredPolicy) return this.#authoredPolicy;
    return this.#policy
      ? { stockEligibility: authorableEligibility(this.#policy.stockEligibility) }
      : undefined;
  }

  /** Replace the authored stock eligibility. Omitted fields take the server defaults. */
  setStockEligibility(stockEligibility: AuthoredStockEligibility): this {
    this.#authoredPolicy = parseAuthoredPolicy({
      stockEligibility: stockEligibility as unknown as JsonObject,
    });
    return this;
  }

  #transport: Transport | null;

  constructor(
    data: Portfolio | JsonObject,
    options: PortfolioHandleOptions = {},
  ) {
    const record = { ...(data as JsonObject) };
    const wireId =
      options.id ??
      (typeof record.portfolioId === "string" ? record.portfolioId : null) ??
      (typeof record.id === "string" ? record.id : null);
    delete record.portfolioId;
    delete record.id;

    this.name = String(record.name ?? "");
    if (typeof record.initialValue === "number") {
      this.initialValue = record.initialValue;
    }
    if (typeof record.cash === "number") {
      this.cash = record.cash;
    }
    if (typeof record.buyingPower === "number") {
      this.buyingPower = record.buyingPower;
    }
    this.strategies = Array.isArray(record.strategies)
      ? (record.strategies.filter(
          (s): s is JsonObject =>
            typeof s === "object" && s !== null && !Array.isArray(s),
        ) as unknown as Strategy[])
      : [];
    if (typeof record.main === "boolean") this.main = record.main;
    if (typeof record.supportsFractionalShares === "boolean") {
      this.supportsFractionalShares = record.supportsFractionalShares;
    }
    if (typeof record.supportsCrypto === "boolean") {
      this.supportsCrypto = record.supportsCrypto;
    }
    if (typeof record.alertsEnabled === "boolean") {
      this.alertsEnabled = record.alertsEnabled;
    }
    if (record.dividendPolicy === "cash" || record.dividendPolicy === "reinvest") {
      this.dividendPolicy = record.dividendPolicy;
    }
    if (record.cashSettlement === "T1" || record.cashSettlement === null) {
      this.cashSettlement = record.cashSettlement;
    }
    const parsedDeployment = parseAuthoredDeploymentTiming(record.deployment);
    if (parsedDeployment !== undefined) {
      this.deployment = parsedDeployment;
    }
    if (
      record.type === "paper" ||
      record.type === "live" ||
      record.type === "chat"
    ) {
      this.type = record.type;
    }
    if (typeof record.isActive === "boolean") this.isActive = record.isActive;
    if (Array.isArray(record.strategyNames)) {
      this.strategyNames = record.strategyNames.map(String);
    }
    if (typeof record.createdAt === "string") this.createdAt = record.createdAt;
    if (typeof record.updatedAt === "string") this.updatedAt = record.updatedAt;
    if (typeof record.brokerage === "string") this.brokerage = record.brokerage;
    if (isReadonlyPortfolioPolicy(record.policy)) {
      this.#policy = record.policy;
    } else if (isJsonObject(record.policy)) {
      this.#authoredPolicy = parseAuthoredPolicy(record.policy);
    }

    for (const [key, value] of Object.entries(record)) {
      if (KNOWN_PORTFOLIO_KEYS.has(key)) {
        continue;
      }
      // Hostile wire keys must never replace the prototype or shadow prototype
      // methods/getters (`toJSON`, `save`, `deploy`, `backtest`, `policy`, ...).
      if (
        key === "__proto__" ||
        key === "constructor" ||
        key === "prototype" ||
        key in PortfolioHandle.prototype
      ) {
        continue;
      }
      Object.defineProperty(this, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    this.id = wireId;
    this.#transport = options.transport ?? null;
  }

  static from(
    data: Portfolio | JsonObject,
    options: PortfolioHandleOptions = {},
  ): PortfolioHandle {
    return new PortfolioHandle(data, options);
  }

  /** Omit `id` — class fields would otherwise serialize as `"id": null`. */
  toJSON(): JsonObject {
    const body: JsonObject = {
      name: this.name,
      strategies: this.strategies as unknown as JsonObject[],
    };
    if (this.initialValue !== undefined) body.initialValue = this.initialValue;
    if (this.cash !== undefined) body.cash = this.cash;
    if (this.buyingPower !== undefined) body.buyingPower = this.buyingPower;
    if (this.main !== undefined) body.main = this.main;
    if (this.supportsFractionalShares !== undefined) {
      body.supportsFractionalShares = this.supportsFractionalShares;
    }
    if (this.supportsCrypto !== undefined) {
      body.supportsCrypto = this.supportsCrypto;
    }
    if (this.alertsEnabled !== undefined) {
      body.alertsEnabled = this.alertsEnabled;
    }
    if (this.dividendPolicy !== undefined) {
      body.dividendPolicy = this.dividendPolicy;
    }
    if (this.cashSettlement !== undefined) {
      body.cashSettlement = this.cashSettlement;
    }
    if (this.deployment !== undefined) {
      const deployment: JsonObject = { frequency: this.deployment.frequency };
      for (const [depKey, depVal] of Object.entries(this.deployment)) {
        if (depVal !== undefined) deployment[depKey] = depVal as JsonValue;
      }
      body.deployment = deployment;
    }
    if (this.type !== undefined) body.type = this.type;
    if (this.isActive !== undefined) body.isActive = this.isActive;
    if (this.strategyNames !== undefined) {
      body.strategyNames = this.strategyNames;
    }
    if (this.createdAt !== undefined) body.createdAt = this.createdAt;
    if (this.updatedAt !== undefined) body.updatedAt = this.updatedAt;
    if (this.brokerage !== undefined) body.brokerage = this.brokerage;
    const authored = this.authoredPolicy;
    if (authored) body.policy = authored as unknown as JsonObject;
    for (const [key, value] of Object.entries(this)) {
      if (
        KNOWN_PORTFOLIO_KEYS.has(key) ||
        key === "__proto__" ||
        key === "constructor" ||
        key === "prototype" ||
        key in PortfolioHandle.prototype ||
        value === undefined ||
        typeof value === "function"
      ) {
        continue;
      }
      body[key] = value as JsonValue;
    }
    return body;
  }

  async #resolveTransport(transport?: Transport): Promise<Transport> {
    if (transport) return transport;
    if (this.#transport) return this.#transport;
    // Lazy: avoids importing NexusTradeClient at module load (cycle with client).
    const { NexusTradeClient, clientTransport } = await import("./client.ts");
    this.#transport = clientTransport(NexusTradeClient.fromEnvironment());
    return this.#transport;
  }

  /** Persist as a chat draft. Sets `.id` to the ChatPortfolio id. */
  async save(options: {
    idempotencyKey: string;
    transport?: Transport;
  }): Promise<PortfolioHandle> {
    const transport = await this.#resolveTransport(options.transport);
    const response = await transport.request("POST", "portfolios", {
      body: this.toJSON(),
      idempotencyKey: options.idempotencyKey,
    });
    const result = response.portfolio;
    if (!isJsonObject(result) || typeof result.portfolioId !== "string") {
      throw new NexusTradeApiError(
        NO_HTTP_STATUS,
        "invalid_response",
        "Portfolio save response is missing portfolioId.",
      );
    }
    this.id = result.portfolioId;
    this.#transport = transport;
    return this;
  }

  /**
   * Mint/activate the real paper portfolio.
   * Returns a *different* id than `save()` — see `DeployResult.portfolioId`.
   */
  async deploy(options: {
    frequency?: string;
    transport?: Transport;
  } = {}): Promise<DeployResult> {
    if (!this.id) {
      throw new Error("Portfolio must be saved before deploy().");
    }
    const transport = await this.#resolveTransport(options.transport);
    const body: JsonObject = {};
    if (options.frequency !== undefined) body.frequency = options.frequency;
    const response = await transport.request(
      "POST",
      `portfolios/${encodePathSegment(this.id)}/deploy`,
      { body },
    );
    const result = isJsonObject(response.deployment)
      ? response.deployment
      : response;
    if (!isJsonObject(result) || typeof result.portfolioId !== "string") {
      throw new NexusTradeApiError(
        NO_HTTP_STATUS,
        "invalid_response",
        "Deploy response is missing portfolioId.",
      );
    }
    return {
      portfolioId: String(result.portfolioId),
      chatPortfolioId:
        typeof result.chatPortfolioId === "string"
          ? result.chatPortfolioId
          : undefined,
      name: typeof result.name === "string" ? result.name : "",
      outcome: typeof result.outcome === "string" ? result.outcome : "",
      deploymentType:
        typeof result.deploymentType === "string"
          ? result.deploymentType
          : undefined,
    };
  }

  async undeploy(options: { transport?: Transport } = {}): Promise<JsonObject> {
    if (!this.id) {
      throw new Error("Portfolio must be saved before undeploy().");
    }
    const transport = await this.#resolveTransport(options.transport);
    const response = await transport.request(
      "POST",
      `portfolios/${encodePathSegment(this.id)}/undeploy`,
      { body: {} },
    );
    const result = isJsonObject(response.undeployment)
      ? response.undeployment
      : response;
    if (!isJsonObject(result)) {
      throw new NexusTradeApiError(
        NO_HTTP_STATUS,
        "invalid_response",
        "Undeploy response is missing body.",
      );
    }
    return result;
  }

  /** By id once saved; inline body before. */
  async backtest(options: {
    startDate: string;
    endDate: string;
    idempotencyKey: string;
    baseline?: string;
    /** Typed benchmark `{ type, symbol, name? }`; never with `baseline`. */
    baselineAsset?: JsonObject;
    interval?: string;
    initialValue?: number;
    generateEvents?: boolean;
    feeConfig?: JsonObject;
    /** Overrides the portfolio's own dividend policy for this run only. */
    dividendPolicy?: DividendPolicy;
    transport?: Transport;
  }): Promise<JsonObject> {
    const transport = await this.#resolveTransport(options.transport);
    const input: JsonObject = this.id
      ? {
          portfolioId: this.id,
          startDate: options.startDate,
          endDate: options.endDate,
        }
      : {
          portfolio: this.toJSON(),
          startDate: options.startDate,
          endDate: options.endDate,
        };
    if (options.baseline !== undefined) input.baseline = options.baseline;
    if (options.baselineAsset !== undefined) {
      input.baselineAsset = options.baselineAsset;
    }
    if (options.interval !== undefined) input.interval = options.interval;
    if (options.initialValue !== undefined) {
      input.initialValue = options.initialValue;
    }
    if (options.generateEvents !== undefined) {
      input.generateEvents = options.generateEvents;
    }
    if (options.feeConfig !== undefined) input.feeConfig = options.feeConfig;
    if (options.dividendPolicy !== undefined) {
      input.dividendPolicy = options.dividendPolicy;
    }

    const response = await transport.request("POST", "backtests/batch", {
      body: { backtests: [input] },
      idempotencyKey: options.idempotencyKey,
    });
    const operations = response.operations;
    if (
      !Array.isArray(operations) ||
      operations.length !== 1 ||
      !isJsonObject(operations[0])
    ) {
      throw new NexusTradeApiError(
        NO_HTTP_STATUS,
        "invalid_response",
        "Backtest response is missing operations.",
      );
    }
    return operations[0];
  }
}

export function portfolioHandleFromWire(
  data: unknown,
  options: PortfolioHandleOptions = {},
): PortfolioHandle {
  if (!isJsonObject(data)) {
    throw new NexusTradeApiError(
      NO_HTTP_STATUS,
      "invalid_response",
      "Portfolio response is not an object.",
    );
  }
  return PortfolioHandle.from(data, options);
}
