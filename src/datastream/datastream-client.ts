import * as Schematic from '../api/types';
import { SchematicEnvironment } from '../environments';
import type { DatastreamWSClient } from './websocket-client';
import { DataStreamResp, DataStreamReq, DataStreamError, EntityType, MessageType } from './types';
import { RulesEngineClient } from '../rules-engine';
import type { CheckFlagOptions } from '../wrapper';
import { Logger } from '../logger';
import { LazyEmitter } from './emitter';
import { partialCompany, partialUser, deepCopyCompany as deepCopyCompanyFn, parentIdOf, setParentId } from './merge';
import * as serializers from '../serialization';

// Import cache providers from the cache module
import type { CacheProvider } from '../cache/types';
import { LocalCache } from '../cache/local';
import { RedisCacheProvider, type RedisClient } from '../cache/redis';

/**
 * Options for configuring the DataStream client
 */
export interface DataStreamClientOptions {
  /** Schematic API key for authentication */
  apiKey: string;
  /**
   * Base URL for the API, converted to its WebSocket counterpart (e.g.
   * https://api.schematichq.com -> wss://datastream.schematichq.com).
   * Defaults to the standard Schematic API environment.
   */
  baseURL?: string;
  /** Logger for debug/info/error messages */
  logger: Logger;
  /** Cache TTL in milliseconds (default: 5 minutes) */
  cacheTTL?: number;
  /** Pre-created, connected redis client for all cache providers (if not provided, uses memory cache) */
  redisClient?: RedisClient;
  /** Redis key prefix for all cache keys (default: 'schematic:') */
  redisKeyPrefix?: string;
  /** Custom cache provider for company entities (overrides Redis config if provided) */
  companyCache?: CacheProvider<Schematic.RulesengineCompany>;
  /** Custom cache provider for user entities (overrides Redis config if provided) */
  userCache?: CacheProvider<Schematic.RulesengineUser>;
  /** Custom cache provider for flag entities (overrides Redis config if provided) */
  flagCache?: CacheProvider<Schematic.RulesengineFlag>;
  /** Enable replicator mode for external data synchronization */
  replicatorMode?: boolean;
  /** Health check URL for replicator mode (default: http://localhost:8090/ready) */
  replicatorHealthURL?: string;
  /** Health check interval for replicator mode in milliseconds (default: 30 seconds) */
  replicatorHealthCheck?: number;
}

/**
 * Pending request handler type for companies and users
 */
type PendingRequestHandler<T> = (value: T | null) => void;

// Cache key constants
const CACHE_KEY_PREFIX_COMPANY = 'company';
const CACHE_KEY_PREFIX_USER = 'user';  
const CACHE_KEY_PREFIX_FLAGS = 'flags';
const RESOURCE_TIMEOUT = 30 * 1000; // 30 seconds
const DEFAULT_TTL = 24 * 60 * 60 * 1000; // 24 hours (matches Go defaultTTL)
const MAX_CACHE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days (matches Go maxCacheTTL)
// Replicator mode defaults, applied only when replicatorMode is enabled (matches Go WithDatastream)
const DEFAULT_REPLICATOR_HEALTH_URL = 'http://localhost:8090/ready';
const DEFAULT_REPLICATOR_HEALTH_CHECK = 30 * 1000; // 30 seconds
const COMPANY_ID_KEY = 'id';
const COMPANY_ID_PREFIX = 'comp_';

// Mirrors the server, which resolves keys by company ID only when they are
// exactly {"id": "comp_..."}.
function companyIdFromKeys(keys: Record<string, string>): string | undefined {
  const entries = Object.entries(keys);
  if (entries.length !== 1) {
    return undefined;
  }
  const [key, value] = entries[0];
  return key === COMPANY_ID_KEY && value.startsWith(COMPANY_ID_PREFIX) ? value : undefined;
}

function companyIdKeys(id: string): Record<string, string> {
  return { [COMPANY_ID_KEY]: id };
}

/**
 * DataStreamClient provides a comprehensive client for Schematic's datastream
 * with caching, flag evaluation, and entity management matching the Go implementation
 */
export class DataStreamClient extends LazyEmitter {
  private readonly apiKey: string;
  private readonly baseURL: string;
  private readonly logger: Logger;
  private readonly cacheTTL: number;

  // Cache providers
  private readonly companyCacheProvider: CacheProvider<Schematic.RulesengineCompany>;
  private readonly userCacheProvider: CacheProvider<Schematic.RulesengineUser>;
  private readonly flagsCacheProvider: CacheProvider<Schematic.RulesengineFlag>;

  // Key→ID mapping cache providers (two-level caching)
  private readonly companyKeyCacheProvider: CacheProvider<string>;
  private readonly userKeyCacheProvider: CacheProvider<string>;

  // WebSocket client
  private wsClient?: DatastreamWSClient;

  // Rules engine for flag evaluation
  private rulesEngine: RulesEngineClient;

  // Replicator mode configuration
  private readonly replicatorMode: boolean;
  private readonly replicatorHealthURL?: string;
  private readonly replicatorHealthCheck: number;
  private replicatorReady = false;
  private warnedRulesEngineUnavailable = false;
  private replicatorHealthInterval?: NodeJS.Timeout;
  private replicatorCacheVersion?: string;

  // Pending requests - maps cache key to array of handlers
  private pendingCompanyRequests = new Map<string, PendingRequestHandler<Schematic.RulesengineCompany>[]>();
  private pendingUserRequests = new Map<string, PendingRequestHandler<Schematic.RulesengineUser>[]>();
  private pendingFlagRequest?: PendingRequestHandler<boolean>;

  constructor(options: DataStreamClientOptions) {
    super();

    this.apiKey = options.apiKey;
    // Default to the standard API environment, mirroring the REST client —
    // the WS layer maps api.* hosts to their datastream.* counterpart.
    this.baseURL = options.baseURL ?? SchematicEnvironment.Default;
    this.logger = options.logger;
    this.cacheTTL = options.cacheTTL ?? DEFAULT_TTL;

    // Initialize cache providers based on configuration
    this.companyCacheProvider = this.createCacheProvider(options, 'company');
    this.userCacheProvider = this.createCacheProvider(options, 'user');
    this.flagsCacheProvider = this.createCacheProvider(options, 'flag');

    // Initialize key→ID mapping cache providers
    this.companyKeyCacheProvider = this.createKeyCacheProvider(options);
    this.userKeyCacheProvider = this.createKeyCacheProvider(options);

    // Replicator mode settings
    this.replicatorMode = options.replicatorMode ?? false;
    // Default the health URL only in replicator mode; an explicit value wins.
    // Without a health URL the SDK never marks the replicator ready or learns its cache version.
    this.replicatorHealthURL = this.replicatorMode
      ? options.replicatorHealthURL || DEFAULT_REPLICATOR_HEALTH_URL
      : options.replicatorHealthURL;
    this.replicatorHealthCheck = options.replicatorHealthCheck || DEFAULT_REPLICATOR_HEALTH_CHECK;

    // Replicator mode requires a shared cache (Redis or custom providers)
    if (this.replicatorMode && !options.redisClient && !options.companyCache && !options.userCache && !options.flagCache) {
      throw new Error('Replicator mode requires a Redis client or custom cache providers for shared cache access');
    }

    // Initialize rules engine
    this.rulesEngine = new RulesEngineClient();
  }

  /**
   * Creates cache providers based on configuration options
   * Priority: custom cache provider > Redis client > memory cache
   * Flag cache uses special TTL logic matching Go implementation
   */
  private createCacheProvider<T>(options: DataStreamClientOptions, cacheType: 'company' | 'user' | 'flag'): CacheProvider<T> {
    // Check for custom cache provider first
    let customProvider: CacheProvider<T> | undefined;
    switch (cacheType) {
      case 'company':
        customProvider = options.companyCache as CacheProvider<T>;
        break;
      case 'user':
        customProvider = options.userCache as CacheProvider<T>;
        break;
      case 'flag':
        customProvider = options.flagCache as CacheProvider<T>;
        break;
    }

    if (customProvider) {
      this.logger.debug(`Using custom cache provider for ${cacheType} cache`);
      return customProvider;
    }

    // Calculate TTL based on cache type
    const cacheTTL = this.calculateCacheTTL(cacheType);

    // Use Redis if a client is provided
    if (options.redisClient) {
      this.logger.debug(`Using Redis cache provider for ${cacheType} cache (TTL: ${cacheTTL}ms)`);
      return new RedisCacheProvider<T>({
        client: options.redisClient,
        keyPrefix: options.redisKeyPrefix || 'schematic:',
        ttl: cacheTTL,
      });
    }

    // Default to memory cache
    this.logger.debug(`Using memory cache provider for ${cacheType} cache (TTL: ${cacheTTL}ms)`);
    return new LocalCache<T>({ ttl: cacheTTL });
  }

  /**
   * Creates a key→ID mapping cache provider (always string values)
   * Uses Redis if available, otherwise memory cache
   */
  private createKeyCacheProvider(options: DataStreamClientOptions): CacheProvider<string> {
    const cacheTTL = this.cacheTTL;

    if (options.redisClient) {
      return new RedisCacheProvider<string>({
        client: options.redisClient,
        keyPrefix: options.redisKeyPrefix || 'schematic:',
        ttl: cacheTTL,
      });
    }

    return new LocalCache<string>({ ttl: cacheTTL });
  }

  /**
   * Calculates cache TTL based on cache type, matching Go implementation
   * - Flag cache: use the greater of maxCacheTTL (30 days) or configured cacheTTL
   * - Other caches: use configured cacheTTL (defaults to 24 hours)
   */
  private calculateCacheTTL(cacheType: 'company' | 'user' | 'flag'): number {
    if (cacheType === 'flag') {
      // Flag TTL logic matches Go: use greater of maxCacheTTL or configured TTL
      return Math.max(MAX_CACHE_TTL, this.cacheTTL);
    }
    return this.cacheTTL;
  }

  /**
   * Start initializes and starts the datastream client
   */
  public async start(): Promise<void> {
    // Initialize rules engine first
    try {
      await this.rulesEngine.initialize();
      this.logger.debug('Rules engine initialized successfully');
    } catch (error) {
      this.logger.warn(`Failed to initialize rules engine: ${error}`);
    }

    // In replicator mode, we don't establish WebSocket connections
    if (this.replicatorMode) {
      this.logger.info('Replicator mode enabled - skipping WebSocket connection');
      if (this.replicatorHealthURL) {
        this.startReplicatorHealthCheck();
      }
      return;
    }

    this.logger.info('Starting DataStream client');

    // Create WebSocket client (lazy-require to avoid loading 'ws' in edge runtimes)
    const { DatastreamWSClient } = require('./websocket-client') as typeof import('./websocket-client');
    this.wsClient = new DatastreamWSClient({
      url: this.baseURL,
      apiKey: this.apiKey,
      logger: this.logger,
      messageHandler: this.handleMessage.bind(this),
      connectionReadyHandler: this.handleConnectionReady.bind(this),
    });

    // Set up event handlers
    this.wsClient.on('connected', () => {
      this.emit('connected');
    });

    this.wsClient.on('disconnected', () => {
      this.emit('disconnected');
      this.clearPendingRequests();
    });

    this.wsClient.on('ready', () => {
      this.emit('ready');
    });

    this.wsClient.on('not-ready', () => {
      this.emit('not-ready');
    });

    this.wsClient.on('error', (error) => {
      this.emit('error', error);
    });

    // Start WebSocket client
    this.wsClient.start();
  }

  /**
   * IsConnected returns whether the WebSocket connection is active.
   *
   * In replicator mode there is no WebSocket, and this reports the replicator's
   * readiness instead, the same value isCacheReady() returns there. That
   * behavior is kept for backward compatibility; to ask whether flag checks can
   * be served from the cache, use isCacheReady().
   */
  public isConnected(): boolean {
    if (this.replicatorMode) {
      return this.isReplicatorReady();
    }

    return this.wsClient?.isConnected() ?? false;
  }

  /**
   * GetCompany retrieves a company by keys, using cache or datastream. A child
   * company comes back with its parent's credits pooled in, and rejects if the
   * parent cannot be fetched.
   */
  public async getCompany(keys: Record<string, string>): Promise<Schematic.RulesengineCompany> {
    return this.withParentCredits(await this.getCompanyWithoutParent(keys));
  }

  /**
   * GetCompanyWithoutParent resolves keys the way getCompany does but returns a
   * child with its own credit figures, so it never waits on the child's parent.
   */
  public async getCompanyWithoutParent(keys: Record<string, string>): Promise<Schematic.RulesengineCompany> {
    // Check cache first for any of the keys
    const cached = await this.getCompanyFromCache(keys);
    if (cached) {
      this.logger.debug(`Company found in cache for keys: ${JSON.stringify(keys)}`);
      return cached;
    }

    // Handle replicator mode behavior - in replicator mode, only use cached data
    if (this.replicatorMode) {
      throw new Error('Company not found in cache and replicator mode is enabled');
    }

    // If not in cache and not connected, throw error
    if (!this.isConnected()) {
      throw new Error('DataStream client is not connected');
    }

    // Check if there's already a pending request for any of these keys
    const cacheKeys = this.generateCacheKeysForCompany(keys);
    let existingRequest = false;

    for (const cacheKey of cacheKeys) {
      if (this.pendingCompanyRequests.has(cacheKey)) {
        existingRequest = true;
        break;
      }
    }

    return new Promise<Schematic.RulesengineCompany>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.cleanupPendingCompanyRequests(cacheKeys, handler);
        reject(new Error('Timeout while waiting for company data'));
      }, RESOURCE_TIMEOUT);

      const handler: PendingRequestHandler<Schematic.RulesengineCompany> = (company) => {
        clearTimeout(timeout);
        if (company) {
          resolve(company);
        } else {
          reject(new Error('Company not found'));
        }
      };

      // Add handler to all cache keys
      for (const cacheKey of cacheKeys) {
        if (!this.pendingCompanyRequests.has(cacheKey)) {
          this.pendingCompanyRequests.set(cacheKey, []);
        }
        this.pendingCompanyRequests.get(cacheKey)!.push(handler);
      }

      // Only send request if there wasn't already one pending
      if (!existingRequest) {
        this.sendDataStreamRequest({
          entity_type: EntityType.COMPANY,
          keys,
        }).catch((error) => {
          this.cleanupPendingCompanyRequests(cacheKeys, handler);
          reject(error);
        });
      }
    });
  }

  /**
   * GetUser retrieves a user by keys, using cache or datastream
   */
  public async getUser(keys: Record<string, string>): Promise<Schematic.RulesengineUser> {
    // Check cache first for any of the keys
    const cached = await this.getUserFromCache(keys);
    if (cached) {
      this.logger.debug(`User found in cache for keys: ${JSON.stringify(keys)}`);
      return cached;
    }

    // Handle replicator mode behavior - in replicator mode, only use cached data
    if (this.replicatorMode) {
      throw new Error('User not found in cache and replicator mode is enabled');
    }

    // If not in cache and not connected, throw error
    if (!this.isConnected()) {
      throw new Error('DataStream client is not connected');
    }

    // Check if there's already a pending request for any of these keys
    const cacheKeys = this.generateCacheKeysForUser(keys);
    let existingRequest = false;

    for (const cacheKey of cacheKeys) {
      if (this.pendingUserRequests.has(cacheKey)) {
        existingRequest = true;
        break;
      }
    }

    return new Promise<Schematic.RulesengineUser>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.cleanupPendingUserRequests(cacheKeys, handler);
        reject(new Error('Timeout while waiting for user data'));
      }, RESOURCE_TIMEOUT);

      const handler: PendingRequestHandler<Schematic.RulesengineUser> = (user) => {
        clearTimeout(timeout);
        if (user) {
          resolve(user);
        } else {
          reject(new Error('User not found'));
        }
      };

      // Add handler to all cache keys
      for (const cacheKey of cacheKeys) {
        if (!this.pendingUserRequests.has(cacheKey)) {
          this.pendingUserRequests.set(cacheKey, []);
        }
        this.pendingUserRequests.get(cacheKey)!.push(handler);
      }

      // Only send request if there wasn't already one pending
      if (!existingRequest) {
        this.sendDataStreamRequest({
          entity_type: EntityType.USER,
          keys,
        }).catch((error) => {
          this.cleanupPendingUserRequests(cacheKeys, handler);
          reject(error);
        });
      }
    });
  }

  /**
   * GetFlag retrieves a flag by key from cache
   */
  public async getFlag(flagKey: string): Promise<Schematic.RulesengineFlag | null> {
    const cacheKey = this.flagCacheKey(flagKey);
    this.logger.debug(`Retrieving flag from cache: ${flagKey} (cache key: ${cacheKey})`);
    try {
      const result = await this.flagsCacheProvider.get(cacheKey);
      return result || null;
    } catch (error) {
      this.logger.warn(`Failed to retrieve flag from cache: ${error}`);
      return null;
    }
  }

  /**
   * GetAllFlags requests a refresh of all flags from the datastream
   */
  public async getAllFlags(): Promise<void> {
    // Check if there is already a pending request for flags
    if (this.pendingFlagRequest) {
      return new Promise<void>((resolve, reject) => {
        // Wait for existing request to complete
        const originalHandler = this.pendingFlagRequest!;
        this.pendingFlagRequest = (success: boolean | null) => {
          originalHandler(success);
          if (success) {
            resolve();
          } else {
            reject(new Error('Failed to refresh flags'));
          }
        };
      });
    }

    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingFlagRequest = undefined;
        reject(new Error('Timeout while waiting for flags data'));
      }, RESOURCE_TIMEOUT);

      this.pendingFlagRequest = (success: boolean | null) => {
        clearTimeout(timeout);
        this.pendingFlagRequest = undefined;
        if (success) {
          resolve();
        } else {
          reject(new Error('Failed to refresh flags'));
        }
      };

      this.sendDataStreamRequest({
        entity_type: EntityType.FLAGS,
      }).catch((error) => {
        clearTimeout(timeout);
        this.pendingFlagRequest = undefined;
        reject(error);
      });
    });
  }

  /**
   * CheckFlag evaluates a flag for a company and/or user context
   */
  public async checkFlag(
    evalCtx: { company?: Record<string, string>; user?: Record<string, string> },
    flagKey: string,
    options?: CheckFlagOptions
  ): Promise<Schematic.RulesengineCheckFlagResult> {
    if (!this.rulesEngine.isInitialized()) {
      if (!this.warnedRulesEngineUnavailable) {
        this.warnedRulesEngineUnavailable = true;
        this.logger.warn('Rules engine not initialized, flag checks will fall back to the API');
      }
      throw new Error('Rules engine not initialized');
    }

    // Get flag first - return error if not found
    const flag = await this.getFlag(flagKey);
    if (!flag) {
      throw new Error(`Flag not found: ${flagKey}`);
    }

    const needsCompany = evalCtx.company && Object.keys(evalCtx.company).length > 0;
    const needsUser = evalCtx.user && Object.keys(evalCtx.user).length > 0;

    let cachedCompany: Schematic.RulesengineCompany | null = null;
    let cachedUser: Schematic.RulesengineUser | null = null;

    // Try to get cached data first
    if (needsCompany) {
      cachedCompany = await this.getCompanyFromCache(evalCtx.company!);
      this.logger.debug(`Company ${cachedCompany ? 'found in cache' : 'not found in cache'} for keys: ${JSON.stringify(evalCtx.company)}`);
    }
    if (needsUser) {
      cachedUser = await this.getUserFromCache(evalCtx.user!);
      this.logger.debug(`User ${cachedUser ? 'found in cache' : 'not found in cache'} for keys: ${JSON.stringify(evalCtx.user)}`);
    }

    // Handle replicator mode behavior
    if (this.replicatorMode) {
      // In replicator mode, if we don't have all cached data, evaluate with null values instead of fetching
      // The external replicator should have populated the cache with all necessary data
      const company = cachedCompany && (await this.withParentCredits(cachedCompany));
      return this.evaluateFlag(flag, company, cachedUser, options);
    }

    // Non-replicator mode: if we have all cached data we need, use it
    if ((!needsCompany || cachedCompany) && (!needsUser || cachedUser)) {
      this.logger.debug(`All required resources found in cache for flag ${flagKey} evaluation`);
      const company = cachedCompany && (await this.withParentCredits(cachedCompany));
      return this.evaluateFlag(flag, company, cachedUser, options);
    }

    // Check if we're connected to datastream for live fetching
    if (!this.isConnected()) {
      throw new Error('Datastream not connected and required entities not in cache');
    }

    // Fetch missing data from datastream in parallel
    const companyPromise = (needsCompany && !cachedCompany
      ? this.getCompanyWithoutParent(evalCtx.company!)
      : Promise.resolve(cachedCompany)
    ).then((company) => company && this.withParentCredits(company));

    const userPromise = needsUser && !cachedUser
      ? this.getUser(evalCtx.user!)
      : Promise.resolve(cachedUser);

    const [company, user] = await Promise.all([companyPromise, userPromise]);

    // Evaluate against the rules engine
    return this.evaluateFlag(flag, company, user, options);
  }

  /**
   * Public accessor for the cached company snapshot. Used by credit-lease
   * callers that need the company's `credit_balances` so they can substitute
   * a lease-bound view before calling the rules engine.
   */
  public async getCachedCompany(
    keys: Record<string, string>,
  ): Promise<Schematic.RulesengineCompany | null> {
    const company = await this.getCompanyFromCache(keys);
    const parentId = company && parentIdOf(company);
    if (!company || !parentId || !this.rulesEngine.isInitialized()) {
      return company;
    }

    const parent = await this.getCompanyFromCache(companyIdKeys(parentId));
    if (!parent || parent.id !== parentId) {
      return company;
    }
    return this.rulesEngine.mergeParent(company, parent);
  }

  /** Public accessor for the cached user snapshot. */
  public async getCachedUser(
    keys: Record<string, string>,
  ): Promise<Schematic.RulesengineUser | null> {
    return this.getUserFromCache(keys);
  }

  /** Public accessor for the rules engine. Used by credit-lease eval. */
  public getRulesEngine(): RulesEngineClient {
    return this.rulesEngine;
  }

  /**
   * UpdateCompanyMetrics updates company metrics locally (for track events)
   */
  public async updateCompanyMetrics(keys: Record<string, string>, event: string, quantity: number): Promise<void> {
    if (quantity === 0) {
      return;
    }

    const company = await this.getCompanyFromCache(keys);
    if (!company) {
      return; // No company in cache to update
    }

    // Create a deep copy to avoid modifying the cached object
    const updatedCompany = this.deepCopyCompany(company);

    // Update the metric value if it matches the event
    let matched = false;
    if (updatedCompany.metrics) {
      for (const metric of updatedCompany.metrics) {
        // Cache data may use snake_case (wire) or camelCase (Fern) for multi-word keys
        const eventSubtype = metric.eventSubtype
          ?? (metric as unknown as Record<string, unknown>)['event_subtype'];
        if (eventSubtype === event) {
          metric.value = (metric.value || 0) + quantity;
          matched = true;
        }
      }
    }

    if (!matched) {
      return;
    }

    // The replicator owns these keys and their expiry (none by default), so
    // keep it rather than putting the SDK's TTL on them.
    await this.cacheCompanyForKeys(updatedCompany, { keepTTL: this.replicatorMode });
  }

  /**
   * Close gracefully closes the datastream client
   */
  public close(): void {
    this.logger.info('Closing DataStream client');

    // Stop replicator health checks
    if (this.replicatorHealthInterval) {
      clearInterval(this.replicatorHealthInterval);
      this.replicatorHealthInterval = undefined;
    }

    // Clear all pending requests
    this.clearPendingRequests();

    // Close WebSocket client
    if (this.wsClient) {
      this.wsClient.close();
      this.wsClient = undefined;
    }

    this.logger.info('DataStream client closed');
  }

  /**
   * IsReplicatorReady returns whether the external replicator is ready
   */
  public isReplicatorReady(): boolean {
    return this.replicatorReady;
  }

  /**
   * IsReady returns whether the DataStream has its data: in replicator mode,
   * whether the replicator reports ready; otherwise, whether the WebSocket is
   * connected and has finished loading flags.
   */
  public isReady(): boolean {
    if (this.replicatorMode) {
      return this.isReplicatorReady();
    }
    return this.wsClient?.isReady() ?? false;
  }

  /**
   * IsCacheReady returns whether flag checks may be evaluated from the cache.
   *
   * In replicator mode this is the readiness from the replicator's last
   * answer to a health poll: true once it reports its cache complete for the
   * current cache version, false before its first answer or when it answers
   * ready: false. A poll that fails without an answer changes nothing. Until
   * it is true, flag checks skip the cache and use the API.
   *
   * Outside replicator mode the SDK fills its own cache over the WebSocket and
   * fetches what it lacks on demand, so there is nothing to wait for and this
   * returns true.
   */
  public isCacheReady(): boolean {
    if (this.replicatorMode) {
      return this.isReplicatorReady();
    }
    return true;
  }

  /**
   * IsReplicatorMode returns whether the client is running in replicator mode
   */
  public isReplicatorMode(): boolean {
    return this.replicatorMode;
  }

  /**
   * GetReplicatorCacheVersion returns the current cache version from the replicator
   */
  public getReplicatorCacheVersion(): string | undefined {
    return this.replicatorCacheVersion;
  }

  /**
   * GetReplicatorCacheVersionAsync attempts to fetch cache version immediately if not available
   */
  public async getReplicatorCacheVersionAsync(timeoutMs = 2000): Promise<string | undefined> {
    // If we already have a cache version, return it immediately
    if (this.replicatorCacheVersion) {
      return this.replicatorCacheVersion;
    }

    // If we don't have a cache version yet and we're in replicator mode, try to get it
    if (this.replicatorMode && this.replicatorHealthURL) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        const response = await fetch(this.replicatorHealthURL, {
          method: 'GET',
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          const healthData = await response.json() as { ready?: boolean; cache_version?: string; cacheVersion?: string };
          const newCacheVersion = healthData.cache_version || healthData.cacheVersion;
          if (newCacheVersion) {
            this.replicatorCacheVersion = newCacheVersion;
            return newCacheVersion;
          }
        }
      } catch (error) {
        this.logger.debug(`Failed to fetch replicator cache version: ${error}`);
      }
    }

    return undefined;
  }

  /**
   * handleMessage processes incoming datastream messages
   */
  private async handleMessage(message: DataStreamResp): Promise<void> {
    this.logger.debug(`Processing datastream message: EntityType=${message.entity_type}, MessageType=${message.message_type}`);

    try {
      if (message.message_type === MessageType.ERROR) {
        await this.handleErrorMessage(message);
        return;
      }

      switch (message.entity_type) {
        case EntityType.COMPANY:
        case EntityType.COMPANIES:
          await this.handleCompanyMessage(message);
          break;
        case EntityType.USER:
        case EntityType.USERS:
          await this.handleUserMessage(message);
          break;
        case EntityType.FLAGS:
          await this.handleFlagsMessage(message);
          break;
        case EntityType.FLAG:
          await this.handleFlagMessage(message);
          break;
        default:
          this.logger.warn(`Unknown entity type in datastream message: ${message.entity_type}`);
      }
    } catch (error) {
      this.logger.error(`Error processing datastream message: ${error}`);
      this.emit('error', error);
    }
  }

  /**
   * handleCompanyMessage processes company-specific datastream messages
   */
  private async handleCompanyMessage(message: DataStreamResp): Promise<void> {
    let company: Schematic.RulesengineCompany;

    if (message.message_type === MessageType.PARTIAL) {
      const id = message.entity_id;
      if (!id) {
        this.logger.error("Partial company message missing entity_id");
        return;
      }

      const resourceKey = this.resourceIdCacheKey(CACHE_KEY_PREFIX_COMPANY, id);
      const existing = await this.companyCacheProvider.get(resourceKey);
      if (!existing) {
        this.logger.warn(`Cache miss for partial company '${id}', skipping`);
        return;
      }

      try {
        company = partialCompany(existing, message.data as Record<string, unknown>);
      } catch (error) {
        this.logger.error(`Failed to merge partial company: ${error}`);
        return;
      }
    } else {
      try {
        // passthrough (not the Fern default of "fail") so a payload carrying a
        // field this SDK's schema doesn't know about yet — e.g. a server that
        // ships ahead of the pinned SDK — is canonicalized to camelCase for its
        // known fields and kept, rather than dropping the whole entity.
        company = serializers.RulesengineCompany.parseOrThrow(message.data, {
          unrecognizedObjectKeys: "passthrough",
        });
        setParentId(company as unknown as Record<string, unknown>, parentIdOf(company));
      } catch (error) {
        this.logger.warn(`Failed to deserialize company payload: ${error}`);
        return;
      }
    }

    if (!company) {
      return;
    }

    if (message.message_type === MessageType.DELETE) {
      // Remove key→ID mappings
      if (company.keys) {
        for (const [key, value] of Object.entries(company.keys)) {
          const cacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_COMPANY, key, value);
          try {
            await this.companyKeyCacheProvider.delete(cacheKey);
          } catch (error) {
            this.logger.warn(`Failed to delete company key mapping from cache: ${error}`);
          }
        }
      }
      // Remove ID→resource
      const resourceKey = this.resourceIdCacheKey(CACHE_KEY_PREFIX_COMPANY, company.id);
      try {
        await this.companyCacheProvider.delete(resourceKey);
      } catch (error) {
        this.logger.warn(`Failed to delete company resource from cache: ${error}`);
      }
      return;
    }

    // Cache the company
    await this.cacheCompanyForKeys(company);

    // Notify pending requests
    this.notifyPendingCompanyRequests(company.keys || {}, company);
    this.subscribeToParent(company);
  }

  // Must not wait for the parent: it arrives through the message handler that
  // calls this. getCompanyWithoutParent's pending requests keep a burst of
  // children from requesting the same parent twice.
  private subscribeToParent(company: Schematic.RulesengineCompany): void {
    const parentId = parentIdOf(company);
    if (this.replicatorMode || !parentId) {
      return;
    }

    this.getCompanyWithoutParent(companyIdKeys(parentId)).catch((error) => {
      this.logger.debug(`Failed to subscribe to parent company '${parentId}': ${error}`);
    });
  }

  // Pools into a copy so the cache keeps the child's own figures. The
  // replicator fills the cache, so in replicator mode a parent it has not
  // cached leaves the child with its own figures.
  private async withParentCredits(company: Schematic.RulesengineCompany): Promise<Schematic.RulesengineCompany> {
    const parentId = parentIdOf(company);
    if (!parentId) {
      return company;
    }

    const keys = companyIdKeys(parentId);
    let parent = await this.getCompanyFromCache(keys);
    if (!parent) {
      if (this.replicatorMode) {
        this.logger.debug(`Parent company '${parentId}' is not cached; evaluating company '${company.id}' with its own credits`);
        return company;
      }
      try {
        parent = await this.getCompanyWithoutParent(keys);
      } catch (error) {
        throw new Error(`Failed to get parent company ${parentId}: ${error}`);
      }
    }
    if (parent.id !== parentId) {
      throw new Error(`Parent company ${parentId} not found`);
    }

    return this.rulesEngine.mergeParent(company, parent);
  }

  /**
   * handleUserMessage processes user-specific datastream messages
   */
  private async handleUserMessage(message: DataStreamResp): Promise<void> {
    let user: Schematic.RulesengineUser;

    if (message.message_type === MessageType.PARTIAL) {
      const id = message.entity_id;
      if (!id) {
        this.logger.error("Partial user message missing entity_id");
        return;
      }

      const resourceKey = this.resourceIdCacheKey(CACHE_KEY_PREFIX_USER, id);
      const existing = await this.userCacheProvider.get(resourceKey);
      if (!existing) {
        this.logger.warn(`Cache miss for partial user '${id}', skipping`);
        return;
      }

      try {
        user = partialUser(existing, message.data as Record<string, unknown>);
      } catch (error) {
        this.logger.error(`Failed to merge partial user: ${error}`);
        return;
      }
    } else {
      try {
        user = serializers.RulesengineUser.parseOrThrow(message.data, {
          unrecognizedObjectKeys: "passthrough",
        });
      } catch (error) {
        this.logger.warn(`Failed to deserialize user payload: ${error}`);
        return;
      }
    }

    if (!user) {
      return;
    }

    if (message.message_type === MessageType.DELETE) {
      // Remove key→ID mappings
      if (user.keys) {
        for (const [key, value] of Object.entries(user.keys)) {
          const cacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_USER, key, value);
          try {
            await this.userKeyCacheProvider.delete(cacheKey);
          } catch (error) {
            this.logger.warn(`Failed to delete user key mapping from cache: ${error}`);
          }
        }
      }
      // Remove ID→resource
      const resourceKey = this.resourceIdCacheKey(CACHE_KEY_PREFIX_USER, user.id);
      try {
        await this.userCacheProvider.delete(resourceKey);
      } catch (error) {
        this.logger.warn(`Failed to delete user resource from cache: ${error}`);
      }
      return;
    }

    // Cache the user
    await this.cacheUserForKeys(user);

    // Notify pending requests
    this.notifyPendingUserRequests(user.keys || {}, user);
  }

  /**
   * handleFlagsMessage processes bulk flags messages
   */
  private async handleFlagsMessage(message: DataStreamResp): Promise<void> {
    const rawFlags = message.data as unknown[];

    if (!Array.isArray(rawFlags)) {
      this.logger.warn('Expected flags array in bulk flags message');
      return;
    }

    const flags: Schematic.RulesengineFlag[] = [];
    let parseFailureCount = 0;
    let firstFailure: unknown = undefined;
    for (const raw of rawFlags) {
      try {
        flags.push(serializers.RulesengineFlag.parseOrThrow(raw, { unrecognizedObjectKeys: "passthrough" }));
      } catch (error) {
        parseFailureCount++;
        if (firstFailure === undefined) firstFailure = error;
      }
    }
    if (parseFailureCount > 0) {
      this.logger.warn(`Failed to deserialize ${parseFailureCount} flag(s) in bulk message: ${String(firstFailure)}`);
    }

    const results = await Promise.allSettled(
      flags
        .filter((flag) => flag?.key)
        .map(async (flag) => {
          const cacheKey = this.flagCacheKey(flag.key!);
          await this.flagsCacheProvider.set(cacheKey, flag);
          return cacheKey;
        }),
    );

    const cacheKeys = results
      .filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled')
      .map((r) => r.value);

    const failures = results.filter((r) => r.status === 'rejected');
    if (failures.length > 0) {
      this.logger.warn(`Failed to cache ${failures.length} flag(s)`);
    }

    // Delete flags not in the response
    if (this.flagsCacheProvider.deleteMissing) {
      try {
        // Only scan flag keys (flags:*) for better performance
        await this.flagsCacheProvider.deleteMissing(cacheKeys, { scanPattern: 'flags:*' });
      } catch (error) {
        this.logger.warn(`Failed to delete missing flags: ${error}`);
      }
    }

    // Notify pending flag request
    if (this.pendingFlagRequest) {
      this.pendingFlagRequest(true);
    }
  }

  /**
   * handleFlagMessage processes single flag messages
   */
  private async handleFlagMessage(message: DataStreamResp): Promise<void> {
    let flag: Schematic.RulesengineFlag;
    try {
      flag = serializers.RulesengineFlag.parseOrThrow(message.data, {
        unrecognizedObjectKeys: "passthrough",
      });
    } catch (error) {
      this.logger.warn(`Failed to deserialize flag payload: ${error}`);
      return;
    }

    if (!flag?.key) {
      return;
    }

    const cacheKey = this.flagCacheKey(flag.key);

    try {
      switch (message.message_type) {
        case MessageType.DELETE:
          await this.flagsCacheProvider.delete(cacheKey);
          break;
        case MessageType.FULL:
          await this.flagsCacheProvider.set(cacheKey, flag);
          break;
        default:
          this.logger.warn(`Unhandled message type for flag: ${message.message_type}`);
          break;
      }
    } catch (error) {
      this.logger.warn(`Failed to update flag cache: ${error}`);
    }

    // Notify pending flag request
    if (this.pendingFlagRequest) {
      this.pendingFlagRequest(true);
    }
  }

  /**
   * handleErrorMessage processes error messages
   */
  private async handleErrorMessage(message: DataStreamResp): Promise<void> {
    const errorData = message.data as DataStreamError;
    
    if (errorData?.keys && errorData?.entity_type) {
      // Notify pending requests with null/error
      switch (errorData.entity_type) {
        case EntityType.COMPANY:
          this.notifyPendingCompanyRequests(errorData.keys, null);
          break;
        case EntityType.USER:
          this.notifyPendingUserRequests(errorData.keys, null);
          break;
        default:
          this.logger.warn(`Received error for unsupported entity type: ${errorData.entity_type}`);
      }
    }

    // Log the error but don't emit error event - just continue processing like Go implementation
    const errorMessage = errorData?.error || 'Unknown datastream error';
    this.logger.warn(`DataStream error received: ${errorMessage}`);
  }

  /**
   * handleConnectionReady is called when the WebSocket connection is ready
   */
  private async handleConnectionReady(): Promise<void> {
    this.logger.info('DataStream connection is ready');
    
    // Request initial flag data
    try {
      await this.getAllFlags();
      this.logger.debug('Requested initial flag data');
    } catch (error) {
      this.logger.error(`Failed to request initial flag data: ${error}`);
      throw error;
    }
  }

  /**
   * sendDataStreamRequest sends a request to the datastream
   */
  private async sendDataStreamRequest(request: DataStreamReq): Promise<void> {
    if (!this.wsClient || !this.wsClient.isConnected()) {
      throw new Error('DataStream client is not connected');
    }

    this.logger.debug(`Sending datastream request: EntityType=${request.entity_type}, Keys=${JSON.stringify(request.keys)}`);
    
    // Package the message like the Go implementation
    const packagedMessage = {
      data: request
    };
    
    await this.wsClient.sendMessage(packagedMessage);
  }

  /**
   * getCompanyFromCache attempts to retrieve a company from cache using any of the provided keys
   */
  private async getCompanyFromCache(keys: Record<string, string>): Promise<Schematic.RulesengineCompany | null> {
    const id = companyIdFromKeys(keys);
    if (id) {
      try {
        return (await this.companyCacheProvider.get(this.resourceIdCacheKey(CACHE_KEY_PREFIX_COMPANY, id))) ?? null;
      } catch (error) {
        this.logger.warn(`Failed to retrieve company from cache: ${error}`);
        return null;
      }
    }

    for (const [key, value] of Object.entries(keys)) {
      const cacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_COMPANY, key, value);
      try {
        const companyId = await this.companyKeyCacheProvider.get(cacheKey);
        if (companyId) {
          const resourceKey = this.resourceIdCacheKey(CACHE_KEY_PREFIX_COMPANY, companyId);
          const company = await this.companyCacheProvider.get(resourceKey);
          if (company) return company;
        }
      } catch (error) {
        this.logger.warn(`Failed to retrieve company from cache: ${error}`);
      }
    }
    return null;
  }

  /**
   * getUserFromCache attempts to retrieve a user from cache using any of the provided keys
   */
  private async getUserFromCache(keys: Record<string, string>): Promise<Schematic.RulesengineUser | null> {
    for (const [key, value] of Object.entries(keys)) {
      const cacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_USER, key, value);
      try {
        const userId = await this.userKeyCacheProvider.get(cacheKey);
        if (userId) {
          const resourceKey = this.resourceIdCacheKey(CACHE_KEY_PREFIX_USER, userId);
          const user = await this.userCacheProvider.get(resourceKey);
          if (user) return user;
        }
      } catch (error) {
        this.logger.warn(`Failed to retrieve user from cache: ${error}`);
      }
    }
    return null;
  }

  /**
   * cacheCompanyForKeys caches a company for all of its keys
   */
  private async cacheCompanyForKeys(
    company: Schematic.RulesengineCompany,
    { keepTTL = false }: { keepTTL?: boolean } = {},
  ): Promise<void> {
    const keys = company.keys ?? {};
    if (!company.id && Object.keys(keys).length === 0) {
      throw new Error('No keys provided for company lookup');
    }

    // Remove stale key→ID mappings for keys that no longer exist
    const resourceKey = this.resourceIdCacheKey(CACHE_KEY_PREFIX_COMPANY, company.id);
    const existing = await this.companyCacheProvider.get(resourceKey);
    if (existing?.keys) {
      for (const [key, value] of Object.entries(existing.keys)) {
        if (keys[key] === undefined || keys[key] !== value) {
          const staleCacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_COMPANY, key, value);
          try {
            await this.companyKeyCacheProvider.delete(staleCacheKey);
          } catch (error) {
            this.logger.warn(`Failed to delete stale company key mapping '${staleCacheKey}': ${error}`);
          }
        }
      }
    }

    // Cache ID → full resource (single entry)
    await this.cacheSet(this.companyCacheProvider, resourceKey, company, keepTTL);

    // Cache each key → ID
    for (const [key, value] of Object.entries(keys)) {
      const cacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_COMPANY, key, value);
      try {
        await this.cacheSet(this.companyKeyCacheProvider, cacheKey, company.id, keepTTL);
      } catch (error) {
        this.logger.warn(`Failed to cache company key mapping '${cacheKey}': ${error}`);
      }
    }
  }

  private async cacheSet<T>(provider: CacheProvider<T>, key: string, value: T, keepTTL: boolean): Promise<void> {
    if (keepTTL && provider.setKeepTTL) {
      await provider.setKeepTTL(key, value);
      return;
    }
    await provider.set(key, value, this.cacheTTL);
  }

  /**
   * cacheUserForKeys caches a user for all of its keys using two-level indirection
   */
  private async cacheUserForKeys(user: Schematic.RulesengineUser): Promise<void> {
    if (!user.keys || Object.keys(user.keys).length === 0) {
      throw new Error('No keys provided for user lookup');
    }

    // Remove stale key→ID mappings for keys that no longer exist
    const resourceKey = this.resourceIdCacheKey(CACHE_KEY_PREFIX_USER, user.id);
    const existing = await this.userCacheProvider.get(resourceKey);
    if (existing?.keys) {
      for (const [key, value] of Object.entries(existing.keys)) {
        if (user.keys[key] === undefined || user.keys[key] !== value) {
          const staleCacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_USER, key, value);
          try {
            await this.userKeyCacheProvider.delete(staleCacheKey);
          } catch (error) {
            this.logger.warn(`Failed to delete stale user key mapping '${staleCacheKey}': ${error}`);
          }
        }
      }
    }

    // Cache ID → full resource (single entry)
    await this.userCacheProvider.set(resourceKey, user, this.cacheTTL);

    // Cache each key → ID
    for (const [key, value] of Object.entries(user.keys)) {
      const cacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_USER, key, value);
      try {
        await this.userKeyCacheProvider.set(cacheKey, user.id, this.cacheTTL);
      } catch (error) {
        this.logger.warn(`Failed to cache user key mapping '${cacheKey}': ${error}`);
      }
    }
  }

  /**
   * generateCacheKeysForCompany generates all cache keys for a company's keys
   */
  private generateCacheKeysForCompany(keys: Record<string, string>): string[] {
    return Object.entries(keys).map(([key, value]) => 
      this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_COMPANY, key, value)
    );
  }

  /**
   * generateCacheKeysForUser generates all cache keys for a user's keys
   */
  private generateCacheKeysForUser(keys: Record<string, string>): string[] {
    return Object.entries(keys).map(([key, value]) => 
      this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_USER, key, value)
    );
  }

  /**
   * notifyPendingCompanyRequests notifies all pending company requests
   */
  private notifyPendingCompanyRequests(keys: Record<string, string>, company: Schematic.RulesengineCompany | null): void {
    const cacheKeys = this.generateCacheKeysForCompany(keys);
    // The payload's keys never include its ID, so a request made by ID would
    // otherwise wait out its timeout.
    if (company?.id) {
      cacheKeys.push(this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_COMPANY, COMPANY_ID_KEY, company.id));
    }
    for (const cacheKey of cacheKeys) {
      const handlers = this.pendingCompanyRequests.get(cacheKey);
      if (handlers) {
        this.pendingCompanyRequests.delete(cacheKey);
        handlers.forEach(handler => {
          try {
            handler(company);
          } catch (error) {
            this.logger.error(`Error in company request handler: ${error}`);
          }
        });
      }
    }
  }

  /**
   * notifyPendingUserRequests notifies all pending user requests
   */
  private notifyPendingUserRequests(keys: Record<string, string>, user: Schematic.RulesengineUser | null): void {
    for (const [key, value] of Object.entries(keys)) {
      const cacheKey = this.resourceKeyToCacheKey(CACHE_KEY_PREFIX_USER, key, value);
      const handlers = this.pendingUserRequests.get(cacheKey);
      if (handlers) {
        this.pendingUserRequests.delete(cacheKey);
        handlers.forEach(handler => {
          try {
            handler(user);
          } catch (error) {
            this.logger.error(`Error in user request handler: ${error}`);
          }
        });
      }
    }
  }

  /**
   * cleanupPendingCompanyRequests removes a specific handler from pending company requests
   */
  private cleanupPendingCompanyRequests(cacheKeys: string[], handler: PendingRequestHandler<Schematic.RulesengineCompany>): void {
    for (const cacheKey of cacheKeys) {
      const handlers = this.pendingCompanyRequests.get(cacheKey);
      if (handlers) {
        const index = handlers.indexOf(handler);
        if (index !== -1) {
          handlers.splice(index, 1);
        }
        if (handlers.length === 0) {
          this.pendingCompanyRequests.delete(cacheKey);
        }
      }
    }
  }

  /**
   * cleanupPendingUserRequests removes a specific handler from pending user requests
   */
  private cleanupPendingUserRequests(cacheKeys: string[], handler: PendingRequestHandler<Schematic.RulesengineUser>): void {
    for (const cacheKey of cacheKeys) {
      const handlers = this.pendingUserRequests.get(cacheKey);
      if (handlers) {
        const index = handlers.indexOf(handler);
        if (index !== -1) {
          handlers.splice(index, 1);
        }
        if (handlers.length === 0) {
          this.pendingUserRequests.delete(cacheKey);
        }
      }
    }
  }

  /**
   * clearPendingRequests clears all pending requests
   */
  private clearPendingRequests(): void {
    // Clear company requests
    for (const [, handlers] of this.pendingCompanyRequests) {
      handlers.forEach(handler => {
        try {
          handler(null);
        } catch (error) {
          this.logger.error(`Error clearing company request: ${error}`);
        }
      });
    }
    this.pendingCompanyRequests.clear();

    // Clear user requests
    for (const [, handlers] of this.pendingUserRequests) {
      handlers.forEach(handler => {
        try {
          handler(null);
        } catch (error) {
          this.logger.error(`Error clearing user request: ${error}`);
        }
      });
    }
    this.pendingUserRequests.clear();

    // Clear flag request
    if (this.pendingFlagRequest) {
      try {
        this.pendingFlagRequest(false);
      } catch (error) {
        this.logger.error(`Error clearing flag request: ${error}`);
      }
      this.pendingFlagRequest = undefined;
    }
  }

  /**
   * startReplicatorHealthCheck starts periodic health checks for replicator mode
   */
  private startReplicatorHealthCheck(): void {
    if (!this.replicatorHealthURL) {
      return;
    }

    this.logger.info(`Starting replicator health check with URL: ${this.replicatorHealthURL}, interval: ${this.replicatorHealthCheck}ms`);

    // Initial health check
    this.checkReplicatorHealth();

    // Set up periodic health checks
    this.replicatorHealthInterval = setInterval(() => {
      this.checkReplicatorHealth();
    }, this.replicatorHealthCheck);
    this.replicatorHealthInterval.unref();
  }

  /**
   * checkReplicatorHealth performs a single health check against the external replicator
   */
  private async checkReplicatorHealth(): Promise<void> {
    if (!this.replicatorHealthURL) {
      return;
    }

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(this.replicatorHealthURL, {
        method: 'GET',
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      // Read the body whatever the status: while the replicator is still
      // loading its cache, /ready answers 503 with ready: false and the
      // cache_version it is loading. Only a body that parses to an object with
      // a boolean `ready` counts as an answer.
      let healthData: { ready?: unknown; cache_version?: string; cacheVersion?: string } | null;
      try {
        healthData = await response.json() as typeof healthData;
      } catch (error) {
        throw new Error(`HTTP ${response.status}: unparseable health response (${error})`);
      }
      if (healthData === null || typeof healthData !== 'object' || typeof healthData.ready !== 'boolean') {
        throw new Error(`HTTP ${response.status}: health response has no boolean ready field`);
      }
      const wasReady = this.replicatorReady;
      this.replicatorReady = healthData.ready;

      // Extract cache version from response if available
      const newCacheVersion = healthData.cache_version || healthData.cacheVersion;
      if (newCacheVersion && newCacheVersion !== this.replicatorCacheVersion) {
        const oldVersion = this.replicatorCacheVersion;
        this.replicatorCacheVersion = newCacheVersion;
        this.logger.info(`Cache version changed from ${oldVersion || '(null)'} to ${newCacheVersion}`);
      }

      // Log state changes
      if (this.replicatorReady && !wasReady) {
        this.logger.info('External replicator is now ready');
        this.emit('replicator-health-changed', true);
      } else if (!this.replicatorReady && wasReady) {
        this.logger.info('External replicator is no longer ready');
        this.emit('replicator-health-changed', false);
      }
    } catch (error) {
      // A failed poll (network error, timeout, or no parseable answer) says
      // nothing about whether the replicator's cache is complete, so it keeps
      // the readiness and cache_version from the last answer. Flipping to not
      // ready here would send every check to the API on one replicator blip.
      // A replicator that is actually reloading answers ready: false.
      this.logger.debug(`Replicator health check failed: ${error}`);
    }
  }

  /**
   * flagCacheKey generates a cache key for a flag
   */
  private flagCacheKey(key: string): string {
    // Use replicator cache version if available, otherwise use rules engine version
    const versionKey = this.replicatorMode && this.replicatorCacheVersion 
      ? this.replicatorCacheVersion 
      : this.getRulesEngineVersionKey();
    
    const cacheKey = `${CACHE_KEY_PREFIX_FLAGS}:${versionKey}:${key.toLowerCase()}`;
    
    this.logger.debug(`Generated flag cache key - flag: ${key}, mode: ${this.replicatorMode ? 'replicator' : 'datastream'}, version: ${versionKey}, cacheKey: ${cacheKey}`);
    
    return cacheKey;
  }

  /**
   * resourceIdCacheKey generates a cache key for an ID-based resource lookup
   */
  private resourceIdCacheKey(resourceType: string, id: string): string {
    const versionKey = this.replicatorMode && this.replicatorCacheVersion
      ? this.replicatorCacheVersion
      : this.getRulesEngineVersionKey();
    return `${resourceType}:${versionKey}:${id}`;
  }

  /**
   * resourceKeyToCacheKey generates a cache key for a resource
   */
  private resourceKeyToCacheKey(resourceType: string, key: string, value: string): string {
    // Use replicator cache version if available, otherwise use rules engine version
    const versionKey = this.replicatorMode && this.replicatorCacheVersion 
      ? this.replicatorCacheVersion 
      : this.getRulesEngineVersionKey();
    return `${resourceType}:${versionKey}:${key.toLowerCase()}:${value.toLowerCase()}`;
  }

  /**
   * deepCopyCompany creates a complete deep copy of a Company struct
   */
  private deepCopyCompany(company: Schematic.RulesengineCompany): Schematic.RulesengineCompany {
    return deepCopyCompanyFn(company);
  }

  private async evaluateFlag(
    flag: Schematic.RulesengineFlag,
    company: Schematic.RulesengineCompany | null,
    user: Schematic.RulesengineUser | null,
    options?: CheckFlagOptions
  ): Promise<Schematic.RulesengineCheckFlagResult> {
    const defaultValue = flag.defaultValue ?? false;

    try {
      this.logger.debug(`Evaluating flag with rules engine: ${JSON.stringify({ flagId: flag.id, flagRules: flag.rules?.length || 0, companyId: company?.id, userId: user?.id })}`);

      const result = await this.rulesEngine.checkFlagWithOptions(flag, company, user, options);
      this.logger.debug(`Rules engine evaluation result: ${JSON.stringify(result)}`);

      return {
        flagKey: flag.key,
        value: result.value ?? defaultValue,
        reason: result.reason || 'RULES_ENGINE_EVALUATION',
        companyId: company?.id,
        userId: user?.id,
        flagId: flag.id,
        ruleId: result.ruleId,
        ruleType: result.ruleType,
        entitlement: result.entitlement
          ? {
              ...result.entitlement,
              metricResetAt: result.entitlement.metricResetAt
                ? new Date(result.entitlement.metricResetAt)
                : undefined,
            }
          : undefined,
      };
    } catch (error) {
      this.logger.error(`Rules engine evaluation failed: ${error}`);
      // Fallback to default value on error
      return {
        flagKey: flag.key,
        value: defaultValue,
        reason: 'RULES_ENGINE_ERROR',
        companyId: company?.id,
        userId: user?.id,
        flagId: flag.id,
      };
    }
  }

  /**
   * getRulesEngineVersionKey gets the version key from the rules engine
   */
  private getRulesEngineVersionKey(): string {
    try {
      if (this.rulesEngine.isInitialized()) {
        return this.rulesEngine.getVersionKey();
      }
    } catch (error) {
      this.logger.warn(`Failed to get rules engine version key: ${error}`);
    }
    // Fallback to '1' if rules engine is not available or fails
    return '1';
  }
}