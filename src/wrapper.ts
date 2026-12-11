import * as api from "./api";
import { SchematicClient as BaseClient } from "./Client";

import { type CacheProvider, LocalCache } from "./cache";
import { ConsoleLogger, type Logger, type LogLevel } from "./logger";
import { EventBuffer } from "./events";
import { EventCaptureClient } from "./event-capture";
import { offlineFetcher, provideFetcher } from "./core/fetcher/custom";
import { RUNTIME } from "./core/runtime";
import { DataStreamClient, type DataStreamClientOptions } from "./datastream";
import type { RedisClient } from "./cache/redis";
import {
    CreditLeaseManager,
    DEFAULT_PREWARM_POLL_INTERVAL_MS,
    DEFAULT_PREWARM_RESOLVE_TIMEOUT_MS,
    DEFAULT_RESERVATION_TTL_MS,
    DEFAULT_SWEEP_INTERVAL_MS,
    LeaseStore,
    MAX_RESERVATION_TTL_MS,
    RESERVATION_TTL_SKEW_ALLOWANCE_MS,
    RedisLeaseStore,
    RedisReservationStore,
    ReservationStore,
    SHUTDOWN_DRAIN_TIMEOUT_MS,
    settleWithin,
    unrefTimer,
    type ILeaseStore,
    type IReservationStore,
    type CheckOptions,
    type CheckResult,
    type CreditLeaseConfig,
    type CreditLeaseMode,
    type Reservation,
    type TrackWithReservationOptions,
} from "./credits";
import { buildPreflightOptions, checkWithLease } from "./credits/check";
import { checkWithServerReservation } from "./credits/server-check";
import { buildReservationTrackEvent, consumeReservationAndBuildEvent } from "./credits/track";

// Idempotency-key namespace for the Track event a reservation settles into.
// Deterministic per reservation, so a recovery emit (work outlived the local
// reservation TTL) and an accidental double `trackWithReservation` collapse to
// one event server-side: the events pipeline dedupes by (account, env,
// event_type, key) for 24h before any credit consumption runs.
const RESERVATION_TRACK_IDEMPOTENCY_PREFIX = "lease-reservation:";

/**
 * Configuration options for the SchematicClient
 */
export interface SchematicOptions {
    /** API key for authentication */
    apiKey?: string;
    /** Custom base URL for API endpoints */
    basePath?: string;
    /** Cache provider configuration */
    cacheProviders?: {
        /** Providers for caching flag check results */
        flagChecks?: CacheProvider<CheckFlagWithEntitlementResponse>[];
    };
    /** Enable DataStream for real-time updates */
    useDataStream?: boolean;
    /** DataStream configuration options */
    dataStream?: {
        /** Cache TTL in milliseconds (default: 5 minutes) */
        cacheTTL?: number;
        /** Pre-created, connected redis client for DataStream caching */
        redisClient?: RedisClient;
        /** Redis key prefix for all cache keys (default: 'schematic:') */
        redisKeyPrefix?: string;
        /** Enable replicator mode for external data synchronization */
        replicatorMode?: boolean;
        /** Health check URL for replicator mode (default: http://localhost:8090/ready) */
        replicatorHealthURL?: string;
        /** Health check interval for replicator mode in milliseconds (default: 30 seconds) */
        replicatorHealthCheck?: number;
    };
    /** If using an API key that is not environment-specific, use this option to specify the environment */
    environmentId?: string;
    /** Custom base URL for the event capture service (default: https://c.schematichq.com) */
    eventCaptureBaseURL?: string;
    /** Interval in milliseconds for flushing event buffer */
    eventBufferInterval?: number;
    /** Default values for feature flags */
    flagDefaults?: { [key: string]: boolean };
    /** Additional HTTP headers for API requests */
    headers?: Record<string, string>;
    /** Custom logger implementation. When provided, its own level configuration is respected and `logLevel` is ignored. */
    logger?: Logger;
    /** Minimum level for the default logger (default: "warn"). Ignored when a custom `logger` is provided. */
    logLevel?: LogLevel;
    /** Enable offline mode to prevent network activity */
    offline?: boolean;
    /** The default maximum time to wait for a response in milliseconds */
    timeoutMs?: number;
    /**
     * Enable credit reservation behavior on `check` / `trackWithReservation`.
     * Omit to keep the SDK credit-unaware.
     *
     * Client mode (local leases) requires DataStream (or replicator mode) so
     * the SDK has the cached flag + company state it needs to gate locally
     * against the lease balance. Without DataStream the SDK gates in server
     * mode instead — one `check-and-reserve` API call per check. See
     * `CreditLeaseConfig.mode`.
     */
    creditLeases?: CreditLeaseConfig;
}

/**
 * Options for a single flag check.
 *
 * `creditCost`, `usage` and `eventUsage` are preflight inputs: they ask
 * "would this action be allowed?" rather than "is it allowed now". They apply
 * on every evaluation path, forwarded to the WASM rules engine's
 * `checkFlagWithOptions` when the flag is evaluated locally (DataStream) and
 * sent as the request body's `preflight` when it is evaluated over the REST
 * API. The engine picks the most specific knob for each condition it
 * evaluates. No reservation is issued; for lease-backed gating use `check()`.
 */
export interface CheckFlagOptions {
    /** Default value to return on error. Can be a boolean or a function returning a boolean. If not provided, uses configured flag defaults */
    defaultValue?: boolean | (() => boolean);
    /** The maximum time to wait for a response in milliseconds */
    timeoutMs?: number;
    /**
     * Pre-computed cost of the action, keyed by credit id. Highest precedence
     * for credit-balance gates. A cost of zero means the action is free, not
     * that the input is absent.
     */
    creditCost?: Record<string, number>;
    /**
     * Quantity applied to whatever numeric condition is being evaluated. Zero
     * has no effect. Both the REST request body and the local (WASM) engine
     * take an integer, so a fraction rounds up rather than letting the check
     * pass on less usage than the action is about to record.
     */
    usage?: number;
    /**
     * Simulated quantity scoped to a specific event subtype. Preferred over
     * `usage` when the subtype is known. Deliberately singular: one check
     * preflights one action. `quantity` rounds up the same way `usage` does,
     * and zero has no effect.
     */
    eventUsage?: { eventSubtype: string; quantity: number };
    /**
     * An event to price against credit-balance conditions whose event subtype
     * matches, the way the API burns it: `quantity` times the condition's
     * consumption rate, plus each named quantity times its rate in the
     * condition's quantity rates. For an inference call, `quantity` is the
     * request count and `quantities` the token counts as the event reports
     * them (input tokens including the cached and cache-creation subsets).
     * Keys without a rate cost nothing. An absent or zero `quantity` means
     * one. Ranks below `creditCost` and above `eventUsage` and `usage`;
     * negative values make the engine return an error.
     *
     * Only local (DataStream) evaluation applies this today: the REST flag
     * check does not accept it yet, so a check that goes over the API drops
     * it and logs a warning.
     */
    eventQuantities?: { eventSubtype: string; quantity?: number; quantities?: Record<string, number> };
}

/**
 * Optional metadata for a track event. Only fields that are explicitly set are
 * sent to the capture service.
 */
export interface TrackOptions {
    /** Client-supplied dedupe key. Duplicate events with the same key (scoped to the environment) are dropped server-side for 24 hours. */
    idempotencyKey?: string;
    /** Timestamp the event was sent. Required when trustedClientClock is true. Defaults to the time the event is enqueued. */
    sentAt?: Date;
    /** When true, use sentAt as the effective event timestamp instead of server receipt time. Requires a secret API key and sentAt. */
    trustedClientClock?: boolean;
    /** Import historical data without affecting billing. Requires a secret API key and trustedClientClock. */
    backfill?: boolean;
}

/**
 * Optional metadata for an identify event. Only fields that are explicitly set
 * are sent to the capture service.
 */
export interface IdentifyOptions {
    /** Client-supplied dedupe key. Duplicate events with the same key (scoped to the environment) are dropped server-side for 24 hours. */
    idempotencyKey?: string;
    /**
     * Credit type IDs to acquire leases for in the background after the
     * identify event is enqueued. Fire-and-forget — failures are logged but
     * never surface to the caller. Equivalent to calling `client.prewarm()`
     * directly with the same evalCtx and creditTypeIds. No-op unless
     * `creditLeases` is configured on the client.
     */
    prewarm?: string[];
}

export interface CheckFlagWithEntitlementResponse {
    companyId?: string;
    entitlement?: api.RulesengineFeatureEntitlement;
    err?: string;
    flagKey: string;
    flagId?: string;
    reason: string;
    ruleId?: string;
    ruleType?: api.RulesengineRuleType;
    userId?: string;
    value: boolean;
}

/** The `usage` / `eventUsage` half of a preflight, which moves as one unit. */
type PreflightUsageKnobs = Pick<api.PreflightRequestBody, "usage" | "eventUsage">;

/**
 * The usage knobs a check's options imply, in the wire shape the REST flag
 * check takes, or undefined when the options name neither knob.
 *
 * Naming a knob and sending one are different things: a zero is dropped from
 * the result (the API reads it as no effect, and sending it would cost the
 * check its cache entry for a hypothetical that changes nothing), as is a
 * quantity the server would reject. Either way the options *named* the pair,
 * so the return is an empty object rather than undefined — a caller that says
 * `usage: 0` means "this action is free", not "use whatever the evaluation
 * context carries".
 */
function usageKnobsFromOptions(
    options: CheckFlagOptions,
    key: string,
    logger: Logger,
): PreflightUsageKnobs | undefined {
    if (options.usage === undefined && options.eventUsage === undefined) return undefined;
    const knobs: PreflightUsageKnobs = {};

    if (options.eventUsage !== undefined) {
        const quantity = wireQuantity(options.eventUsage.quantity, "eventUsage.quantity", key, logger);
        if (quantity !== undefined && quantity > 0) {
            knobs.eventUsage = { eventSubtype: options.eventUsage.eventSubtype, quantity };
        }
    }
    if (options.usage !== undefined) {
        const usage = wireQuantity(options.usage, "usage", key, logger);
        if (usage !== undefined && usage > 0) {
            knobs.usage = usage;
        }
    }

    return knobs;
}

/**
 * The quantity as the REST body takes it, or undefined when it is not one the
 * server would accept.
 *
 * The wire quantity is an integer and the question a preflight asks is an upper
 * bound, so a fraction rounds up: the check must not pass on less usage than
 * the action is about to record. NaN, Infinity and negatives are rejected
 * server-side, so dropping one here keeps a malformed hypothetical from turning
 * the whole check into an error. That silently answers a narrower question than
 * the caller asked, in the permissive direction, so it warns.
 */
function wireQuantity(quantity: number, field: string, key: string, logger: Logger): number | undefined {
    if (!Number.isFinite(quantity) || quantity < 0) {
        logger.warn(
            `Preflight ${field} of ${quantity} for flag ${key} is not a usable quantity; dropping it, so the check answers against the current balance rather than the hypothetical one`,
        );
        return undefined;
    }
    return Math.ceil(quantity);
}

/**
 * Combines a preflight the caller put on the evaluation context with the one
 * the check options imply.
 *
 * `usage` and `eventUsage` move together: they ask the same question at
 * different granularities, so taking one from each source would preflight two
 * different actions. Options that name either own the pair; options that name
 * neither leave the caller's pair alone. A credit cost the options carry wins
 * over the caller's, since it is the cost this check was priced with, and
 * otherwise the caller's rides along; nothing here can recompute it.
 */
function mergedPreflight(
    caller: api.PreflightRequestBody | undefined,
    options: CheckFlagOptions | undefined,
    key: string,
    logger: Logger,
): api.PreflightRequestBody | undefined {
    const knobs = options === undefined ? undefined : usageKnobsFromOptions(options, key, logger);
    if (knobs === undefined && options?.creditCost === undefined) {
        return caller;
    }

    const { usage, eventUsage } = knobs ?? { usage: caller?.usage, eventUsage: caller?.eventUsage };
    const creditCost = options?.creditCost ?? caller?.creditCost;

    const preflight: api.PreflightRequestBody = {};
    if (creditCost !== undefined) preflight.creditCost = creditCost;
    if (eventUsage !== undefined) preflight.eventUsage = eventUsage;
    if (usage !== undefined) preflight.usage = usage;

    return Object.keys(preflight).length > 0 ? preflight : undefined;
}

/** Prefixes Schematic's secure ids carry, whatever key name they are passed under. */
const COMPANY_ID_PREFIX = "comp_";

/**
 * The Schematic id hiding among a set of entity keys, recognized by its secure-id
 * prefix. The server reads keys this way once a key lookup has come up empty, so
 * `{ account_id: "comp_1" }` resolves and `{ id: "acme" }` does not: the prefix
 * decides, not the key's name.
 */
function schematicId(keys: Record<string, string>, prefix: string): string | undefined {
    return Object.values(keys).find((value) => typeof value === "string" && value.startsWith(prefix));
}

/**
 * The options a local (WASM) evaluation runs with: the caller's options, with
 * the merged preflight's knobs in place of whatever the options carried. The
 * merge already decided which source owns each knob, so a knob it dropped is
 * one the engine must not see.
 */
function engineOptions(
    options: CheckFlagOptions | undefined,
    preflight: api.PreflightRequestBody | undefined,
): CheckFlagOptions | undefined {
    if (options === undefined && preflight === undefined) return undefined;
    return {
        defaultValue: options?.defaultValue,
        timeoutMs: options?.timeoutMs,
        creditCost: preflight?.creditCost,
        usage: preflight?.usage,
        eventUsage: preflight?.eventUsage,
        // The REST preflight has no counterpart, so the evaluation context
        // cannot carry one; the options' copy goes through as is.
        eventQuantities: options?.eventQuantities,
    };
}

export class SchematicClient extends BaseClient {
    private datastreamClient?: DataStreamClient;
    private eventBuffer: EventBuffer;
    private flagCheckCacheProviders: CacheProvider<CheckFlagWithEntitlementResponse>[];
    private flagDefaults: { [key: string]: boolean };
    private logger: Logger;
    private offline: boolean;
    private creditLeaseManager?: CreditLeaseManager;
    private leaseStore?: ILeaseStore;
    private reservations?: IReservationStore;
    // True when lease state lives in a shared (Redis) backend that sibling
    // pods may also be drawing on — close() must then NOT release leases.
    private leaseBackendShared: boolean = false;
    private prewarmResolveTimeoutMs: number = DEFAULT_PREWARM_RESOLVE_TIMEOUT_MS;
    // Configured credit-lease mode; undefined when creditLeases is not set.
    private creditLeaseMode?: CreditLeaseMode;
    // TTL applied to a server-side hold's `expiresAt` (server mode only).
    private serverReservationTTL: number = DEFAULT_RESERVATION_TTL_MS;
    // Set at the top of close(), so work that is still starting is refused
    // rather than racing the teardown.
    private closing: boolean = false;
    // Prewarms `identify` spawned and nobody awaits. close() waits them out:
    // an acquire that lands after the release installs a lease nothing
    // releases, and its credits stay held until the server expires them.
    private readonly pendingPrewarms = new Set<Promise<void>>();

    /**
     * Creates a new instance of the SchematicClient
     * @param opts - Configuration options for the client
     */
    constructor(opts?: SchematicOptions) {
        const {
            apiKey = "",
            basePath: basePathOpt,
            eventBufferInterval,
            eventCaptureBaseURL: eventCaptureBaseURLOpt,
            flagDefaults = {},
            logLevel,
            timeoutMs,
        } = opts ?? {};
        let { offline = false } = opts ?? {};

        // Treat a blank URL option the same as an unset one. Consumers routinely
        // forward an env var straight through (`basePath: process.env.X`), which
        // is `""` when that var is present-but-empty — an extremely common shape
        // (a blank `SCHEMATIC_*_URL=` line copied from a .env template). An empty
        // string would otherwise survive the downstream `?? default` (which only
        // rescues null/undefined) and produce a broken base URL — e.g. event
        // capture's `"" + "/batch"` = "/batch" — silently dropping every event
        // batch, including the lease-tagged Track events that settle credit
        // usage. Normalizing to undefined lets the built-in prod defaults apply.
        const basePath = basePathOpt && basePathOpt.trim() !== "" ? basePathOpt : undefined;
        const eventCaptureBaseURL =
            eventCaptureBaseURLOpt && eventCaptureBaseURLOpt.trim() !== "" ? eventCaptureBaseURLOpt : undefined;

        // A consumer-provided logger owns its own level configuration, so we use
        // it as-is and ignore logLevel. Otherwise build the default
        // ConsoleLogger at the requested level (defaulting to "warn").
        const logger: Logger = opts?.logger ?? new ConsoleLogger(logLevel);

        // Set headers
        const headers: Record<string, string> = {};
        if (opts?.environmentId) {
            headers["X-Schematic-Environment-Id"] = opts.environmentId;
        }
        if (opts?.headers) {
            Object.assign(headers, opts.headers);
        }

        // Handle implied offline mode
        if (offline) {
            if (apiKey !== "") {
                logger.debug("Offline mode enabled, ignoring API key");
            }
        } else if (apiKey === "" && !offline) {
            logger.warn("No API key was provided, running in offline mode");
            offline = true;
        }

        // Build the fetcher once and share it with the event capture client so
        // that offline mode, default headers, and retry/logging behavior stay
        // consistent across API calls and event capture submissions.
        const fetcher = offline ? offlineFetcher : provideFetcher(headers);

        // Initialize wrapped client
        super({
            apiKey,
            environment: basePath,
            fetcher,
            timeoutInSeconds: timeoutMs !== undefined ? timeoutMs / 1000 : undefined,
        });

        this.logger = logger;

        // Forward the same SDK identifying headers (X-Fern-Language,
        // X-Fern-SDK-Name, X-Fern-SDK-Version, etc.) that BaseClient added to
        // this._options.headers so that capture-service requests are
        // attributable to the same SDK build as REST requests.
        const sdkHeaders: Record<string, string> = {};
        const baseClientHeaders = this._options?.headers;
        if (baseClientHeaders) {
            for (const [key, value] of Object.entries(baseClientHeaders)) {
                if (typeof value === "string") {
                    sdkHeaders[key] = value;
                }
            }
        }

        const captureClient = new EventCaptureClient({
            apiKey,
            fetcher,
            headers: sdkHeaders,
            baseUrl: eventCaptureBaseURL,
            timeoutMs,
        });
        this.eventBuffer = new EventBuffer(captureClient, {
            interval: eventBufferInterval,
            logger,
            offline,
        });
        this.flagCheckCacheProviders = opts?.cacheProviders?.flagChecks ?? [
            new LocalCache<CheckFlagWithEntitlementResponse>(),
        ];
        this.flagDefaults = flagDefaults;
        this.offline = offline;

        // Initialize DataStream client if enabled
        if (opts?.useDataStream && !offline) {
            const edgeRuntimes = ["workerd", "edge-runtime", "browser", "web-worker"];
            const isEdgeRuntime = edgeRuntimes.includes(RUNTIME.type);
            const isReplicatorMode = opts.dataStream?.replicatorMode === true;

            if (isEdgeRuntime && !isReplicatorMode) {
                logger.warn(
                    `DataStream is not supported in ${RUNTIME.type} runtime and will be disabled. ` +
                        `DataStream requires Node.js APIs (WebSocket) that are not available in edge/browser environments. ` +
                        `Use replicatorMode for edge runtime compatibility.`,
                );
            } else {
                const datastreamOptions: DataStreamClientOptions = {
                    apiKey,
                    baseURL: basePath,
                    logger,
                    cacheTTL: opts.dataStream?.cacheTTL,
                    redisClient: opts.dataStream?.redisClient,
                    redisKeyPrefix: opts.dataStream?.redisKeyPrefix,
                    replicatorMode: opts.dataStream?.replicatorMode,
                    replicatorHealthURL: opts.dataStream?.replicatorHealthURL,
                    replicatorHealthCheck: opts.dataStream?.replicatorHealthCheck,
                };

                this.datastreamClient = new DataStreamClient(datastreamOptions);
                this.datastreamClient.start().catch((error) => {
                    logger.error(`Failed to start DataStream client: ${error}`);
                    this.datastreamClient = undefined;
                });
            }
        }

        // Set up credit lease + reservation plumbing if the caller opted in.
        if (opts?.creditLeases && offline) {
            logger.warn(
                "creditLeases is configured but the client is in offline mode — lease-gated checks are " +
                    "disabled and check() will return flag defaults with no credit gating.",
            );
        }
        if (opts?.creditLeases && !offline) {
            const mode: CreditLeaseMode = opts.creditLeases.mode ?? "auto";
            this.creditLeaseMode = mode;
            const configuredTTL = opts.creditLeases.defaultReservationTTL ?? DEFAULT_RESERVATION_TTL_MS;
            // The API refuses a hold expiring more than MAX_RESERVATION_TTL_MS
            // after its own clock, and this TTL is applied to the caller's, so
            // clamp a step below the cap to leave room for skew. Only server
            // mode sends the value to the API: in client mode it sizes the
            // local sweep, so clamping it there would shorten holds for no
            // reason and the warning would be untrue.
            const maxTTL = MAX_RESERVATION_TTL_MS - RESERVATION_TTL_SKEW_ALLOWANCE_MS;
            this.serverReservationTTL = mode === "client" ? configuredTTL : Math.min(configuredTTL, maxTTL);
            if (mode !== "client" && configuredTTL > maxTTL) {
                logger.warn(
                    `creditLeases.defaultReservationTTL of ${configuredTTL}ms is longer than the API will hold ` +
                        `credits for; server-mode holds will be clamped to ${maxTTL}ms (the ` +
                        `${MAX_RESERVATION_TTL_MS}ms maximum, less ${RESERVATION_TTL_SKEW_ALLOWANCE_MS}ms of room ` +
                        "for clock skew).",
                );
            }

            // Server mode holds credits over the API, so none of the local
            // lease plumbing is built. Options that only steer that plumbing
            // would silently do nothing — say so once, at startup. `auto` with
            // no DataStream lands in server mode too, and is the likelier way
            // to get here, so warn for it as well. The DataStream client is
            // wired above, so the field already answers whether DataStream is
            // enabled, including the runtimes where it was asked for and
            // refused.
            if (mode === "server" || (mode === "auto" && !this.datastreamClient)) {
                const clientOnly = (
                    [
                        "defaultLeaseDuration",
                        "defaultLeaseSize",
                        "lowWaterMark",
                        "sweepIntervalMs",
                        "redisClient",
                        "redisKeyPrefix",
                        "prewarmResolveTimeoutMs",
                        "overrides",
                    ] as const
                ).filter((name) => opts.creditLeases?.[name] !== undefined);
                if (clientOnly.length > 0) {
                    logger.warn(
                        `creditLeases resolves to server mode, so ${clientOnly.join(", ")} will be ignored: ` +
                            "those options only apply to client mode (local leases over DataStream).",
                    );
                }
            }

            // `auto` with no DataStream is the server-mode default, not a
            // misconfiguration: check-and-reserve gates over the API instead.
            // `client` without DataStream is the old degraded path — every
            // check() falls back to a plain flag check with usage ignored — so
            // it still warns, once, loudly.
            if (mode === "auto" && !this.datastreamClient) {
                logger.info(
                    "creditLeases is configured and DataStream is not enabled — credit reservations will run in " +
                        "server mode (one check-and-reserve API call per check). Set useDataStream: true " +
                        "(or replicatorMode) for client-side leases.",
                );
            }
            if (mode === "client" && !this.datastreamClient) {
                logger.warn(
                    "creditLeases is configured but DataStream is not enabled — check() will fall back to " +
                        "plain flag checks with NO credit gating (usage is ignored). Set useDataStream: true " +
                        "(or replicatorMode) to enable lease-gated checks.",
                );
            }
        }
        // Client-mode plumbing: lease + reservation stores, the manager, and
        // the sweeper. Server mode builds none of it.
        if (opts?.creditLeases && !offline && this.creditLeaseModeUsesLeases()) {
            const sweepMs = opts.creditLeases.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
            // Lease + reservation state belongs in a shared cache so gating
            // holds across horizontally-scaled pods. Prefer an explicit
            // `creditLeases.redisClient`, but otherwise reuse the Redis client
            // the DataStream cache is already configured with — so an existing
            // Redis setup backs leases automatically, with no second client to
            // wire up. Same for the key prefix.
            const redisClient = opts.creditLeases.redisClient ?? opts.dataStream?.redisClient;
            const keyPrefix = opts.creditLeases.redisKeyPrefix ?? opts.dataStream?.redisKeyPrefix;
            if (redisClient) {
                // Shared-state backend: lease balance + reservation table live
                // in Redis. Lua-script-driven atomicity gives cross-pod gating
                // without a separate lock service.
                this.leaseBackendShared = true;
                this.leaseStore = new RedisLeaseStore({
                    client: redisClient,
                    keyPrefix,
                    defaultLeaseDurationMs: opts.creditLeases.defaultLeaseDuration,
                });
                this.reservations = new RedisReservationStore({
                    client: redisClient,
                    leaseStore: this.leaseStore,
                    sweepIntervalMs: sweepMs,
                    keyPrefix,
                });
            } else {
                // No shared backend configured: fall back to per-process
                // in-memory stores. In a horizontally-scaled deployment each pod
                // then acquires and gates against its own leases, which defeats
                // the cross-pod over-spend protection that is the point of
                // leasing — so warn rather than degrade silently.
                logger.warn(
                    "creditLeases is enabled without a shared Redis backend; lease and reservation " +
                        "state will be kept per-process. Configure dataStream.redisClient (or " +
                        "creditLeases.redisClient) so leases gate correctly across multiple SDK instances.",
                );
                this.leaseStore = new LeaseStore();
                this.reservations = new ReservationStore(this.leaseStore, sweepMs);
            }
            this.reservations.startSweep();
            this.creditLeaseManager = new CreditLeaseManager({
                creditsClient: this.credits,
                leaseStore: this.leaseStore,
                logger,
                config: opts.creditLeases,
            });
            this.prewarmResolveTimeoutMs =
                opts.creditLeases.prewarmResolveTimeoutMs ?? DEFAULT_PREWARM_RESOLVE_TIMEOUT_MS;
        }
    }

    /**
     * Returns whether DataStream is enabled and available
     */
    private useDataStream(): boolean {
        return this.datastreamClient !== undefined;
    }

    /**
     * Whether a flag check should be evaluated from the DataStream cache. Single
     * checks (`checkFlagWithEntitlement`, and `checkFlag` through it) and bulk
     * checks (`checkFlags` with keys) both ask this, so they cannot drift apart.
     * In replicator mode the cache is read only once the replicator reports it
     * ready; until then flag checks take the API path.
     */
    private useDataStreamCache(): boolean {
        return this.useDataStream() && this.datastreamClient!.isCacheReady();
    }

    /**
     * Whether the configured mode wants the local lease plumbing (stores,
     * manager, sweeper). Read during construction, after the DataStream client
     * has been wired, so `auto` can resolve against it.
     */
    private creditLeaseModeUsesLeases(): boolean {
        if (this.creditLeaseMode === undefined || this.creditLeaseMode === "server") return false;
        if (this.creditLeaseMode === "client") return true;
        return this.datastreamClient !== undefined;
    }

    /**
     * Which reservation mode a `check()` with `usage` resolves to right now.
     * `undefined` means no credit gating at all — `creditLeases` isn't
     * configured, or the client is offline.
     *
     * `auto` is resolved per check rather than once at startup so a DataStream
     * that failed to start after construction (its `start()` rejection clears
     * `datastreamClient`) falls to server mode instead of silently dropping
     * every check to a plain, ungated flag check.
     */
    private effectiveLeaseMode(): "client" | "server" | undefined {
        if (this.creditLeaseMode === undefined || this.offline) return undefined;
        if (this.creditLeaseMode === "server") return "server";
        if (this.creditLeaseMode === "client") return "client";
        const clientPlumbingReady = !!this.creditLeaseManager && !!this.leaseStore && !!this.reservations;
        return this.datastreamClient !== undefined && clientPlumbingReady ? "client" : "server";
    }

    /**
     * Checks the value of a feature flag for the given evaluation context
     * @param evalCtx - The context (company and/or user) for evaluating the feature flag
     * @param key - The unique identifier of the feature flag
     * @param options - Optional configuration for the flag check
     * @returns Promise resolving to the flag's boolean value, falling back to default if unavailable
     * @throws Will log error and return flag default if check fails
     */
    async checkFlag(evalCtx: api.CheckFlagRequestBody, key: string, options?: CheckFlagOptions): Promise<boolean> {
        const resp = await this.checkFlagWithEntitlement(evalCtx, key, options);
        return resp.value;
    }

    /**
     * Checks the value of a feature flag and returns entitlement details for the given evaluation context
     * @param evalCtx - The context (company and/or user) for evaluating the feature flag
     * @param key - The unique identifier of the feature flag
     * @param options - Optional configuration for the flag check
     * @returns Promise resolving to the flag check response including entitlement details
     */
    async checkFlagWithEntitlement(
        evalCtx: api.CheckFlagRequestBody,
        key: string,
        options?: CheckFlagOptions,
    ): Promise<CheckFlagWithEntitlementResponse> {
        const getDefault = (): boolean => {
            if (options?.defaultValue === undefined) {
                return this.getFlagDefault(key);
            }
            return typeof options.defaultValue === "function" ? options.defaultValue() : options.defaultValue;
        };

        if (this.offline) {
            this.logger.debug(`Offline mode enabled, returning default flag value for flag ${key}`);
            return {
                flagKey: key,
                reason: "flag default",
                value: getDefault(),
            };
        }

        if (this.useDataStreamCache()) {
            try {
                // The local engine reads its preflight from the options, so a
                // preflight the caller set on the evaluation context has to be
                // merged in here the way the REST body merges it. Otherwise the
                // same call answers the hypothetical over REST and the plain
                // question over DataStream.
                const preflight = mergedPreflight(evalCtx.preflight, options, key, this.logger);
                const resp = await this.datastreamClient!.checkFlag(evalCtx, key, engineOptions(options, preflight));

                // Enqueue the flag check event
                this.enqueueEvent(api.EventType.FlagCheck, {
                    flagKey: key,
                    value: resp?.value ?? false,
                    reason: resp?.reason ?? "unknown",
                    ruleId: resp?.ruleId,
                    companyId: resp?.companyId,
                    userId: resp?.userId,
                    flagId: resp?.flagId,
                    reqCompany: evalCtx.company,
                    reqUser: evalCtx.user,
                } satisfies api.EventBodyFlagCheck);

                return {
                    companyId: resp.companyId,
                    entitlement: resp.entitlement,
                    err: resp.err,
                    flagKey: resp.flagKey ?? key,
                    flagId: resp.flagId,
                    reason: resp.reason,
                    ruleId: resp.ruleId,
                    ruleType: resp.ruleType,
                    userId: resp.userId,
                    // The engine declining to answer is the case
                    // `defaultValue` exists for, so resolve it the way the
                    // offline and API branches do rather than reaching past
                    // `getDefault` for the registered default.
                    value: resp.value ?? getDefault(),
                };
            } catch (err) {
                this.logger.debug(`Datastream flag check failed (${err}), falling back to API`);
                return this.checkFlagViaAPI(evalCtx, key, options, getDefault);
            }
        }

        return this.checkFlagViaAPI(evalCtx, key, options, getDefault);
    }

    private async checkFlagViaAPI(
        evalCtx: api.CheckFlagRequestBody,
        key: string,
        options?: CheckFlagOptions,
        getDefault?: () => boolean,
    ): Promise<CheckFlagWithEntitlementResponse> {
        const getDefaultValue = getDefault ?? (() => this.getFlagDefault(key));

        try {
            if (options?.eventQuantities !== undefined) {
                this.logger.warn(
                    `Preflight eventQuantities for flag ${key} is only applied by local evaluation; the API check ignores it, so the check answers without it`,
                );
            }
            const preflight = mergedPreflight(evalCtx.preflight, options, key, this.logger);
            // The cache is keyed by flag, company and user, so it cannot tell a
            // hypothetical apart from the plain question. Reading it would answer
            // "would this action be allowed?" with the current balance's verdict,
            // and writing it would serve the hypothetical to every later plain
            // check, so a preflighted check skips the cache in both directions.
            const cacheKey = preflight === undefined ? JSON.stringify({ evalCtx, key }) : undefined;
            if (cacheKey !== undefined) {
                for (const provider of this.flagCheckCacheProviders) {
                    const cached = await provider.get(cacheKey);
                    if (cached !== null && cached !== undefined) {
                        this.logger.debug(`${provider.constructor.name} cache hit for flag ${key}`);
                        return cached;
                    }
                }
            }

            // The merge, not the evaluation context, decides what goes on the
            // wire: it may have dropped a preflight the context carried (the
            // options priced this action at nothing), and leaving the context's
            // copy in place would send the very hypothetical the merge rejected.
            const body = { ...evalCtx, preflight };
            if (preflight === undefined) delete body.preflight;
            const response = await this.features.checkFlag(key, body, {
                timeoutInSeconds: options?.timeoutMs !== undefined ? options.timeoutMs / 1000 : undefined,
            });
            if (response.data.value === undefined) {
                this.logger.debug(`No value returned from feature flag API for flag ${key}, falling back to default`);
                return {
                    flagKey: key,
                    reason: "flag default",
                    value: getDefaultValue(),
                };
            }

            this.logger.debug(`Feature flag API response for ${key}: ${JSON.stringify(response.data)}`);

            const result: CheckFlagWithEntitlementResponse = {
                companyId: response.data.companyId,
                entitlement: response.data.entitlement,
                err: response.data.error,
                flagKey: response.data.flag,
                flagId: response.data.flagId,
                reason: response.data.reason,
                ruleId: response.data.ruleId,
                ruleType: response.data.ruleType as api.RulesengineRuleType | undefined,
                userId: response.data.userId,
                value: response.data.value,
            };

            if (cacheKey !== undefined) {
                try {
                    for (const provider of this.flagCheckCacheProviders) {
                        this.logger.debug(`Caching value for flag ${key} in ${provider.constructor.name}`);
                        await provider.set(cacheKey, result);
                    }
                } catch (cacheErr) {
                    this.logger.warn(`Cache write failed for flag ${key}: ${cacheErr}`);
                }
            }

            return result;
        } catch (err) {
            this.logger.error(`Error checking flag ${key}: ${err}`);
            return {
                flagKey: key,
                reason: "flag default",
                value: getDefaultValue(),
            };
        }
    }

    /**
     * Checks multiple feature flags with caching optimization
     * @param evalCtx - The context (company and/or user) for evaluating the feature flags
     * @param keys - Optional array of flag keys to check. If empty, calls standard checkFlags API
     * @returns Promise resolving to an array of flag check results
     * @throws Will log error and return default values if check fails
     */
    async checkFlags(evalCtx: api.CheckFlagRequestBody, keys?: string[]): Promise<api.CheckFlagResponseData[]> {
        if (this.offline) {
            this.logger.debug(
                `Offline mode enabled, returning default flag values for flags ${keys ? keys.join(", ") : "all"}`,
            );
            if (keys && keys.length > 0) {
                return keys.map((key) => ({
                    flag: key,
                    value: this.getFlagDefault(key),
                    reason: "Offline mode - using default value",
                }));
            } else {
                // In offline mode with no keys, return empty array
                return [];
            }
        }

        try {
            // DataStream path: evaluate all requested keys locally when available.
            // No flag_check events are enqueued for the bulk checkFlags codepath.
            // isConnected() is the WebSocket-mode requirement bulk checks have
            // always had; in replicator mode it equals isCacheReady().
            if (this.useDataStreamCache() && this.datastreamClient!.isConnected() && keys && keys.length > 0) {
                const dsResults = await this.checkFlagsViaDataStream(evalCtx, keys);
                if (dsResults) {
                    return dsResults;
                }
            }

            // If no keys provided or empty array, call standard checkFlags
            if (!keys || keys.length === 0) {
                this.logger.debug("No specific flag keys provided, calling standard checkFlags API");
                const response = await this.features.checkFlags(evalCtx);
                return response.data.flags;
            }

            // Check cache for all requested keys
            const cachedResults: Map<string, api.CheckFlagResponseData> = new Map();
            const missingKeys: string[] = [];

            // Read the cache for every key in parallel. The per-flag cache keys are
            // independent, so with a remote cache provider the reads issue concurrently
            // instead of serially. Order is preserved so missingKeys still mirrors keys.
            const lookups = await Promise.all(
                keys.map(async (key) => {
                    const cacheKey = JSON.stringify({ evalCtx, key });
                    for (const provider of this.flagCheckCacheProviders) {
                        const cached = await provider.get(cacheKey);
                        if (cached !== null && cached !== undefined) {
                            this.logger.debug(`${provider.constructor.name} cache hit for flag ${key}`);
                            return {
                                key,
                                cached: {
                                    flag: key,
                                    value: cached.value,
                                    reason: cached.reason,
                                } as api.CheckFlagResponseData,
                            };
                        }
                    }
                    return { key, cached: null };
                }),
            );

            for (const { key, cached } of lookups) {
                if (cached) {
                    cachedResults.set(key, cached);
                } else {
                    missingKeys.push(key);
                }
            }

            // If all keys were found in cache, return cached results
            if (missingKeys.length === 0) {
                this.logger.debug(`All ${keys.length} flags found in cache`);
                return keys.map((key) => cachedResults.get(key)!);
            }

            // Call API for missing keys by calling standard checkFlags and filtering results
            this.logger.debug(`Cache miss for ${missingKeys.length} flags: ${missingKeys.join(", ")}, calling API`);
            const response = await this.features.checkFlags(evalCtx);
            const apiResults = response.data.flags;

            // Use fresh API values for ALL requested keys to ensure consistency
            // Cache and return the fresh values
            const results: api.CheckFlagResponseData[] = [];

            // Index the API results by flag key so per-key lookups are O(1) instead of
            // re-scanning apiResults for every key (avoids O(N^2) matching).
            const apiResultsByFlag = new Map(apiResults.map((flag) => [flag.flag, flag]));

            // Collect cache writes so they can be issued concurrently after building the
            // results array, instead of awaiting each provider write one flag at a time.
            const cacheWrites: Array<{ cacheKey: string; cacheEntry: CheckFlagWithEntitlementResponse; key: string }> =
                [];

            for (const key of keys) {
                // Find result from API response first (prioritize fresh data)
                const apiResult = apiResultsByFlag.get(key);
                if (apiResult) {
                    // Queue the fresh result for caching
                    const cacheKey = JSON.stringify({ evalCtx, key });
                    const cacheEntry: CheckFlagWithEntitlementResponse = {
                        companyId: apiResult.companyId,
                        entitlement: apiResult.entitlement,
                        err: apiResult.error,
                        flagKey: apiResult.flag,
                        flagId: apiResult.flagId,
                        reason: apiResult.reason,
                        ruleId: apiResult.ruleId,
                        ruleType: apiResult.ruleType as api.RulesengineRuleType | undefined,
                        userId: apiResult.userId,
                        value: apiResult.value,
                    };
                    cacheWrites.push({ cacheKey, cacheEntry, key });
                    results.push(apiResult);
                } else {
                    // Fall back to cached result if API doesn't return this flag
                    const cachedResult = cachedResults.get(key);
                    if (cachedResult) {
                        results.push(cachedResult);
                    } else {
                        // Flag not found anywhere, use default
                        this.logger.debug(`Flag ${key} not found in API response or cache, using default value`);
                        const defaultResult: api.CheckFlagResponseData = {
                            flag: key,
                            value: this.getFlagDefault(key),
                            reason: "Flag not found - using default value",
                        };
                        results.push(defaultResult);
                    }
                }
            }

            // Issue the cache writes concurrently. Errors are isolated per flag so a
            // single failed write doesn't abort the rest (matching prior semantics).
            await Promise.all(
                cacheWrites.map(async ({ cacheKey, cacheEntry, key }) => {
                    try {
                        await Promise.all(
                            this.flagCheckCacheProviders.map((provider) => {
                                this.logger.debug(`Caching value for flag ${cacheKey} in ${provider.constructor.name}`);
                                return provider.set(cacheKey, cacheEntry);
                            }),
                        );
                    } catch (cacheErr) {
                        this.logger.warn(`Cache write failed for flag ${key}: ${cacheErr}`);
                    }
                }),
            );

            this.logger.debug(
                `Checked ${keys.length} flags: used fresh API values for consistency (${missingKeys.length} were cache misses)`,
            );
            return results;
        } catch (err) {
            this.logger.error(`Error checking flags ${keys ? keys.join(", ") : "all"}: ${err}`);

            // Return default values for all requested keys
            if (keys && keys.length > 0) {
                return keys.map((key) => ({
                    flag: key,
                    value: this.getFlagDefault(key),
                    reason: `Error occurred - using default value: ${err}`,
                }));
            } else {
                return [];
            }
        }
    }

    /**
     * Evaluate all requested keys via the DataStream client. Returns an array of
     * results on full success, or null if any key can't be evaluated (caller should
     * fall back to the API path). No flag_check events are enqueued here — bulk
     * checks intentionally do not emit per-flag events.
     */
    private async checkFlagsViaDataStream(
        evalCtx: api.CheckFlagRequestBody,
        keys: string[],
    ): Promise<api.CheckFlagResponseData[] | null> {
        const results: api.CheckFlagResponseData[] = [];

        for (const key of keys) {
            try {
                const resp = await this.datastreamClient!.checkFlag(evalCtx, key);
                results.push({
                    flag: resp.flagKey ?? key,
                    value: resp.value ?? this.getFlagDefault(key),
                    reason: resp.reason,
                    flagId: resp.flagId,
                    ruleId: resp.ruleId,
                    ruleType: resp.ruleType,
                    companyId: resp.companyId,
                    userId: resp.userId,
                    entitlement: resp.entitlement,
                    error: resp.err,
                });
            } catch (err) {
                this.logger.debug(`Datastream checkFlags falling back to API (${err})`);
                return null;
            }
        }

        this.logger.debug(`All ${keys.length} flags evaluated via DataStream`);
        return results;
    }

    /**
     * Reports whether the client started correctly and can serve flag checks.
     * Use it as a start-up gate or a Kubernetes `startupProbe`, with the probe's
     * `timeoutSeconds` above 5. Don't use it for liveness or ongoing readiness:
     * in API mode it depends on Schematic's API, so an outage would pull every
     * pod while flag checks keep serving defaults or cached values. Never
     * rejects; any error resolves to false.
     *
     * - Offline mode: resolves true, since flag checks serve defaults by design.
     * - DataStream: when flag checks are evaluated from the DataStream cache,
     *   the DataStream is ready (the WebSocket is connected and has loaded flags,
     *   or in replicator mode the replicator reports ready) and the rules engine
     *   loaded, resolves true without a network call.
     * - Otherwise this calls `GET /whoami` to verify the API key and resolves true
     *   on success. The call is bounded at 5 seconds with no retries, whatever
     *   the client is configured with. Each call makes one network request.
     */
    async isReady(): Promise<boolean> {
        if (this.offline) return true;
        if (
            this.useDataStreamCache() &&
            this.datastreamClient!.isReady() &&
            this.datastreamClient!.getRulesEngine().isInitialized()
        ) {
            return true;
        }
        try {
            await this.accounts.getWhoAmI({
                maxRetries: 0,
                timeoutInSeconds: 5,
                abortSignal: AbortSignal.timeout(5000),
            });
            return true;
        } catch (err) {
            this.logger.warn(`Schematic readiness check failed: ${err}`);
            return false;
        }
    }

    /**
     * Gracefully shuts down the client by stopping the event buffer, the
     * reservation sweeper, and the DataStream client.
     *
     * Credit leases: with the per-process in-memory backend, this process is
     * the only holder of its leases, so they are released here (best-effort) —
     * their unspent remainder returns to the company balance immediately
     * instead of waiting out the lease expiry. With a shared (Redis) backend,
     * leases are deliberately *not* released: a lease is shared across every
     * SDK instance pointed at the same backend (one row per company+credit),
     * so a single pod shutting down must not release a lease that sibling pods
     * are still drawing on — doing so would refund the grant server-side and
     * pull the balance out from under them. Shared leases reclaim themselves:
     * they expire (client- and server-side) or are fully consumed.
     *
     * Lease work already in flight is waited out before the release, so an
     * acquire that lands mid-shutdown is one the release can see. The wait and
     * the release share one `SHUTDOWN_DRAIN_TIMEOUT_MS` budget, so close()
     * stays bounded however slow the store or the wire is.
     * @returns Promise that resolves when everything has been stopped
     */
    async close(): Promise<void> {
        this.closing = true;
        if (this.reservations) {
            this.reservations.stop();
        }
        if (this.creditLeaseManager) {
            // Refuse new lease work first, so the waits below are waiting on
            // work that is already unwinding rather than work still starting.
            // Both steps run for a shared backend too: the work must not
            // outlive the client, even where there is nothing to release.
            this.creditLeaseManager.stop();
            // One budget across both waits, not each timeout in turn: a caller
            // closing a client wants a bounded shutdown, not the sum of every
            // wait inside it.
            const deadline = Date.now() + SHUTDOWN_DRAIN_TIMEOUT_MS;
            const prewarms = [...this.pendingPrewarms];
            if (!(await settleWithin(prewarms, deadline - Date.now()))) {
                this.logger.warn(
                    `Timed out after ${SHUTDOWN_DRAIN_TIMEOUT_MS}ms waiting for in-flight prewarms on close`,
                );
            }
            await this.creditLeaseManager.drain(deadline - Date.now());
            if (!this.leaseBackendShared) {
                await this.creditLeaseManager.releaseAllLocalLeases(deadline - Date.now());
            }
        }
        if (this.datastreamClient) {
            this.datastreamClient.close();
        }
        return this.eventBuffer.stop();
    }

    /**
     * Pre-warm a credit lease for each given credit type ID, so the first
     * `check()` against it doesn't pay the acquire round-trip. Fire-and-forget
     * — failures are logged but don't throw.
     *
     * When `evalCtx.company` carries only secondary keys (no `id`), `prewarm`
     * actively fetches the company over the datastream (waiting up to
     * `creditLeases.prewarmResolveTimeoutMs` for the WS to connect), which both
     * resolves the id and warms the cache so the first `check()` hits the lease
     * path. Covers a brand-new company too: the fetch retries until the server
     * has ingested the preceding `identify` and can stream it back.
     */
    async prewarm(evalCtx: api.CheckFlagRequestBody, creditTypeIds: string[]): Promise<void> {
        if (!this.creditLeaseManager || !this.leaseStore) {
            this.logger.debug(
                this.effectiveLeaseMode() === "server"
                    ? "prewarm is a no-op in server mode — there is no local lease to warm"
                    : "prewarm called but creditLeases is not configured",
            );
            return;
        }
        if (!evalCtx.company || Object.keys(evalCtx.company).length === 0) {
            this.logger.debug("prewarm requires a company on evalCtx");
            return;
        }
        if (this.closing) {
            // close() only waits out the prewarms it spawned; a caller
            // invoking prewarm() directly would otherwise install a lease
            // after the release has already listed the store.
            this.logger.debug("prewarm: client is closing, skipping acquire");
            return;
        }
        const companyId = await this.resolveCompanyIdWithWait(evalCtx);
        if (!companyId) {
            this.logger.debug(
                `prewarm: company not resolved within ${this.prewarmResolveTimeoutMs}ms for keys ${JSON.stringify(evalCtx.company)} (first check() will acquire)`,
            );
            return;
        }
        await Promise.all(
            creditTypeIds.map((id) =>
                this.creditLeaseManager!.acquireIfNeeded(companyId, id).catch((err) =>
                    this.logger.warn(`prewarm: failed to acquire lease for ${id}: ${err}`),
                ),
            ),
        );
    }

    /**
     * Like `resolveCompanyId` but, on a cache miss, actively fetches the
     * company over the datastream, warming the cache as a side effect. Returns
     * the resolved id, the `comp_`-prefixed id the keys carry if the company
     * never surfaced within `prewarmResolveTimeoutMs`, or undefined.
     *
     * `identify` does not push a company into the datastream cache —  companies
     * are only streamed in response to a request. So we call `getCompanyWithoutParent`
     * (cache-first, then sends the request and awaits the push) rather than
     * passively polling `getCachedCompany`, which would watch an empty cache
     * until it times out. Fetching also primes the cache so the first real
     * `check()` hits the lease path instead of falling back.
     */
    private async resolveCompanyIdWithWait(evalCtx: api.CheckFlagRequestBody): Promise<string | undefined> {
        if (!evalCtx.company) return undefined;
        const datastream = this.datastreamClient;
        if (!datastream || this.prewarmResolveTimeoutMs <= 0) {
            return this.resolveCompanyId(evalCtx);
        }
        const company = evalCtx.company;
        // Fast path — already cached by an earlier check or prewarm.
        const cached = await datastream.getCachedCompany(company);
        if (cached?.id) return cached.id;
        // Actively fetch. Retry across the brief WS-connecting window at boot
        // (getCompany throws "not connected" until the socket is ready),
        // bounded by prewarmResolveTimeoutMs.
        const deadline = Date.now() + this.prewarmResolveTimeoutMs;
        for (;;) {
            // A company resolved for a client that is shutting down warms
            // nothing, and close() would be waiting out the rest of this poll.
            if (this.closing) return undefined;
            try {
                const resolved = await datastream.getCompanyWithoutParent(company);
                if (resolved?.id) return resolved.id;
            } catch (err) {
                this.logger.debug(`prewarm: datastream company fetch failed (${err})`);
            }
            // The keys never resolved, so fall back to a `comp_` value the way
            // the server does once its own key lookup comes up empty.
            if (Date.now() >= deadline) return schematicId(company, COMPANY_ID_PREFIX);
            await new Promise((r) => {
                // Unref'd: a poll between attempts must not hold the process
                // open past close().
                unrefTimer(setTimeout(r, DEFAULT_PREWARM_POLL_INTERVAL_MS));
            });
        }
    }

    /**
     * Credit-aware feature check. When `creditLeases` is configured and the
     * caller passes `usage` (optionally qualified by `eventSubtype`), this
     * gates the check against the company's credit balance and returns a
     * reservation handle on success — pass that handle to
     * `trackWithReservation` when the work completes.
     *
     * In client mode (DataStream enabled) the hold is carved out of a local
     * lease and the flag is evaluated by the WASM engine. In server mode it is
     * a single `check-and-reserve` API call that evaluates the flag and takes
     * the hold server-side. `creditLeases.mode` picks; the default (`auto`)
     * uses client mode when DataStream is enabled and server mode otherwise.
     *
     * When `creditLeases` is not configured (or `usage` is omitted) this falls
     * through to a plain flag check and returns `{allowed: value}` with no
     * reservation, byte-compatible with `checkFlag` semantics. The caller's
     * preflight (`usage` / `eventSubtype`) is still threaded through the plain
     * check, so every evaluation path (datastream, replicator, REST) gates on
     * the post-call balance — just without a reservation.
     */
    async check(evalCtx: api.CheckFlagRequestBody, key: string, options?: CheckOptions): Promise<CheckResult> {
        const getDefault = (): boolean => {
            if (options?.defaultValue === undefined) {
                return this.getFlagDefault(key);
            }
            return typeof options.defaultValue === "function" ? options.defaultValue() : options.defaultValue;
        };

        const fallback = async (): Promise<CheckResult> => {
            const resp = await this.checkFlagWithEntitlement(evalCtx, key, {
                defaultValue: options?.defaultValue,
                timeoutMs: options?.timeoutMs,
                ...(options ? buildPreflightOptions(options) : undefined),
            });
            return {
                allowed: resp.value,
                value: resp.value,
                reason: resp.reason,
                entitlement: resp.entitlement,
                flagKey: resp.flagKey,
                flagId: resp.flagId,
                err: resp.err,
            };
        };

        const mode = this.effectiveLeaseMode();
        if (options?.usage === undefined || mode === undefined) {
            return fallback();
        }

        if (mode === "server") {
            return checkWithServerReservation(
                {
                    features: this.features,
                    credits: this.credits,
                    logger: this.logger,
                    reservationTTL: this.serverReservationTTL,
                    getDefault,
                },
                key,
                evalCtx,
                options,
                fallback,
            );
        }

        // Client mode without the local plumbing (`mode: "client"` and no
        // DataStream) keeps its old behavior: a plain, ungated flag check.
        if (!this.creditLeaseManager || !this.leaseStore || !this.reservations) {
            return fallback();
        }

        return checkWithLease(
            {
                leaseStore: this.leaseStore,
                reservations: this.reservations,
                manager: this.creditLeaseManager,
                datastream: this.datastreamClient,
                logger: this.logger,
                // Lease-path checks must stay visible to flag-check analytics
                // and company last-seen, same as every plain checkFlag path.
                enqueueFlagCheckEvent: (body) => this.enqueueEvent(api.EventType.FlagCheck, body),
            },
            key,
            evalCtx,
            options,
            fallback,
        );
    }

    /**
     * Consume a reservation issued by `check()`. Refunds the unused slice
     * (`creditsReserved - actualQuantity * consumptionRate`) back to the
     * lease's local balance and enqueues a Track event with
     * `quantity = actualQuantity`. The server-side event processor consumes
     * `actualQuantity × consumption_rate` from the company's real credit
     * balance.
     *
     * A server-mode handle has no local hold to refund: the Track event carries
     * the reservation id, and the server settles the hold (refunding the
     * unspent slice) when it processes the event.
     *
     * If the work outlived the reservation's TTL and the sweeper already
     * returned the hold to the lease, the local refund has happened but the
     * usage must still be billed — so we emit the Track anyway (a "recovery"
     * emit). The server bills it against the lease's sub-ledger if the lease is
     * still live, or falls through to a direct grant decrement if the server
     * lease has itself expired.
     *
     * Double-billing is prevented server-side: the Track carries a deterministic
     * `idempotencyKey` derived from the reservation id, and the events pipeline
     * drops duplicates by `(account, env, event_type, key)` for 24h before any
     * credit consumption runs. So a recovery emit racing the normal emit, or an
     * accidental second `trackWithReservation`, collapses to a single billed
     * event — across pods and process restarts, not just within one process.
     */
    async trackWithReservation(
        reservation: Reservation | undefined,
        actualQuantity: number,
        options?: TrackWithReservationOptions,
    ): Promise<void> {
        if (this.offline) return;
        // `check()` allows without a hold in several ordinary cases: the
        // feature isn't credit-metered, the check failed open, `usage` was 0,
        // or credit leases aren't configured. Callers pass `result.reservation`
        // straight through, so take the undefined and tell them how to bill the
        // usage instead of throwing on a settle that has nothing to settle.
        if (!reservation) {
            this.logger.error(
                "trackWithReservation called without a reservation: the check allowed without taking a hold, " +
                    "so there is nothing to settle. Report the usage with track() instead.",
            );
            return;
        }
        // Mirror the check-path usage guard: a non-finite quantity must reach
        // neither the store (`Math.min(NaN, reserved)` claims the reservation
        // with NO refund of the unspent slice) nor the billing event (NaN
        // serializes to `quantity: null`); a negative one would bill negative
        // usage. Skip the settle entirely — the untouched reservation expires
        // at its TTL and the sweeper refunds the full hold, so no credits are
        // lost and nothing bogus is billed.
        if (!Number.isFinite(actualQuantity) || actualQuantity < 0) {
            this.logger.error(
                `trackWithReservation: invalid actualQuantity ${actualQuantity} for reservation ${reservation.id} ` +
                    `— must be a finite, non-negative number; skipping settle (the hold is refunded at its TTL)`,
            );
            return;
        }
        // Server mode: the hold lives on the server and settles by id, so
        // there is nothing local to consume or refund — just emit the Track.
        if (reservation.mode === "server") {
            await this.track(buildReservationTrackEvent(reservation, actualQuantity, options), {
                idempotencyKey: `${RESERVATION_TRACK_IDEMPOTENCY_PREFIX}${reservation.id}`,
            });
            return;
        }
        if (!this.reservations) {
            this.logger.warn(
                "trackWithReservation called but creditLeases is not configured — emitting unsettled track",
            );
            // No local store to settle against, but the billing event must
            // still carry the `leaseId` (the handle was issued by a
            // lease-configured client — dropping it would double-debit the
            // grant) and the deterministic idempotency key (so a duplicate
            // emit still dedupes server-side).
            await this.track(buildReservationTrackEvent(reservation, actualQuantity, options), {
                idempotencyKey: `${RESERVATION_TRACK_IDEMPOTENCY_PREFIX}${reservation.id}`,
            });
            return;
        }
        let track: api.EventBodyTrack;
        let settledLocally: boolean;
        try {
            ({ track, settledLocally } = await consumeReservationAndBuildEvent(
                this.reservations,
                reservation,
                actualQuantity,
                options,
            ));
        } catch (err) {
            // The local settle (store consume/refund) failed — likely an
            // unreachable Redis. The usage still has to be billed: build the
            // Track from the caller-held handle and emit it anyway. The
            // un-settled local hold is reclaimed by the sweeper at its TTL or
            // at lease expiry; the idempotency key below keeps a retried
            // settle from double-billing.
            this.logger.warn(
                `trackWithReservation: failed to settle reservation ${reservation.id} locally (${err}) — emitting track anyway`,
            );
            track = buildReservationTrackEvent(reservation, actualQuantity, options);
            settledLocally = false;
        }
        if (!settledLocally) {
            this.logger.debug(
                `trackWithReservation: reservation ${reservation.id} was not settled locally (expired/swept, already settled, or store unreachable) — emitting track keyed for idempotent server-side dedupe`,
            );
        }
        // Deterministic idempotency key so duplicate/recovery emits dedupe
        // server-side rather than double-billing the lease's sub-ledger. The
        // cached company metric moves only when this call moved local state
        // with it: the server drops a duplicate event on the key, so bumping
        // the metric for one would have a caller's retry deny its own next
        // numeric-limit check until the stream pushes the real figure.
        await this.emitTrack(
            track,
            { idempotencyKey: `${RESERVATION_TRACK_IDEMPOTENCY_PREFIX}${reservation.id}` },
            settledLocally,
        );
    }

    /**
     * The Schematic company id for an evaluation context, resolved in the
     * server's order: every supplied key/value pair is an ordinary entity key
     * and gets looked up first; only when nothing matches is a value read as
     * the company's own id, by its `comp_` prefix rather than by the name of
     * the key it sits under. An account is free to define a key called `id`
     * holding its own identifier, so the name alone settles nothing.
     */
    private async resolveCompanyId(evalCtx: api.CheckFlagRequestBody): Promise<string | undefined> {
        if (!evalCtx.company) return undefined;
        if (this.datastreamClient) {
            const cached = await this.datastreamClient.getCachedCompany(evalCtx.company);
            if (cached?.id) return cached.id;
        }
        return schematicId(evalCtx.company, COMPANY_ID_PREFIX);
    }

    /**
     * Send a non-blocking event to create or update companies and users.
     * Pass `options.prewarm` with credit type IDs to kick off lease acquires in
     * the background after the identify event is enqueued (no-op unless
     * `creditLeases` is configured on the client).
     */
    async identify(body: api.EventBodyIdentify, options?: IdentifyOptions): Promise<void> {
        if (this.offline) return;

        try {
            await this.enqueueEvent("identify", body, options);
        } catch (err) {
            this.logger.error(`Error sending identify event: ${err}`);
        }

        if (options?.prewarm && options.prewarm.length > 0) {
            const evalCtx: api.CheckFlagRequestBody = {
                company: body.company?.keys,
                user: body.keys,
            };
            // Force-flush so the server processes the identify ASAP — without
            // it, the company may sit in the local buffer for up to the
            // buffer's flush interval before the server even sees it, and
            // prewarm's bounded poll would just be waiting on us. Fire-and-forget.
            void this.eventBuffer.flush().catch((err) => {
                this.logger.debug(`identify flush before prewarm failed: ${err}`);
            });
            const prewarming = this.prewarm(evalCtx, options.prewarm).catch((err) => {
                this.logger.warn(`identify prewarm failed: ${err}`);
            });
            this.pendingPrewarms.add(prewarming);
            void prewarming.then(() => this.pendingPrewarms.delete(prewarming));
        }
    }

    /**
     * Send a non-blocking event to track usage
     * @param body - The track event payload containing event details
     * @param options - Optional event metadata (e.g. idempotencyKey, trustedClientClock)
     * @returns Promise that resolves when the event has been enqueued
     * @throws Will log error if event enqueueing fails
     */
    async track(body: api.EventBodyTrack, options?: TrackOptions): Promise<void> {
        return this.emitTrack(body, options, true);
    }

    /**
     * Enqueue a track event, optimistically bumping the cached company metric
     * with it unless `updateMetrics` says not to. The bump is a local
     * prediction of what the stream will push back, so it belongs only to an
     * event that records usage the server has not already counted.
     */
    private async emitTrack(
        body: api.EventBodyTrack,
        options: TrackOptions | undefined,
        updateMetrics: boolean,
    ): Promise<void> {
        if (this.offline) return;

        try {
            await this.enqueueEvent("track", body, options);

            // Update company metrics in DataStream if available. This does not
            // gate on isConnected() or isCacheReady(): single flag checks keep
            // evaluating from the cached company while the WebSocket is down, and
            // in replicator mode the checks served once the replicator reports
            // ready must see usage tracked before then, so the cached usage has
            // to keep moving either way. The bump
            // only touches a company already in the cache, and the next company
            // the server sends replaces the metric value rather than adding to
            // it, so it cannot double count.
            if (updateMetrics && body.company && this.useDataStream()) {
                try {
                    await this.datastreamClient!.updateCompanyMetrics(body.company, body.event, body.quantity ?? 1);
                } catch (err) {
                    this.logger.error(`Failed to update company metrics: ${err}`);
                }
            }
        } catch (err) {
            this.logger.error(`Error sending track event: ${err}`);
        }
    }

    /**
     * Sets the default value for a specific feature flag
     * @param flag - The feature flag identifier
     * @param value - The default boolean value to set
     */
    setFlagDefault(flag: string, value: boolean): void {
        this.flagDefaults[flag] = value;
    }

    /**
     * Sets default values for multiple feature flags at once
     * @param values - Object mapping flag identifiers to their default boolean values
     */
    setFlagDefaults(values: { [key: string]: boolean }): void {
        Object.assign(this.flagDefaults, values);
    }

    private getFlagDefault(flag: string): boolean {
        return this.flagDefaults[flag] ?? false;
    }

    private async enqueueEvent(
        eventType: api.EventType,
        body: api.EventBody,
        options?: TrackOptions | IdentifyOptions,
    ): Promise<void> {
        try {
            const event: api.CreateEventRequestBody = {
                eventType,
                body,
                sentAt: new Date(),
            };

            if (options) {
                if (options.idempotencyKey !== undefined) {
                    event.idempotencyKey = options.idempotencyKey;
                }
                if ("sentAt" in options && options.sentAt !== undefined) {
                    event.sentAt = options.sentAt;
                }
                if ("trustedClientClock" in options && options.trustedClientClock !== undefined) {
                    event.trustedClientClock = options.trustedClientClock;
                }
                if ("backfill" in options && options.backfill !== undefined) {
                    event.backfill = options.backfill;
                }
            }

            this.eventBuffer.push(event);
        } catch (err) {
            this.logger.error(`Error enqueueing ${eventType} event: ${err}`);
        }
    }
}

export class Schematic extends SchematicClient {}
