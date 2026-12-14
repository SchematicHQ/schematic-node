import { LocalCache } from "../../../src/cache/local";
import { DataStreamClient } from "../../../src/datastream/datastream-client";
import { DataStreamResp, EntityType, MessageType } from "../../../src/datastream/types";
import { DatastreamWSClient } from "../../../src/datastream/websocket-client";
import type * as Schematic from "../../../src/api/types";
import { SchematicClient } from "../../../src/wrapper";

const mockWS = {
    on: jest.fn(),
    start: jest.fn(),
    close: jest.fn(),
    isConnected: jest.fn().mockReturnValue(true),
    isReady: jest.fn().mockReturnValue(true),
    sendMessage: jest.fn().mockResolvedValue(undefined),
};
jest.mock("../../../src/datastream/websocket-client", () => ({
    DatastreamWSClient: jest.fn().mockImplementation(() => mockWS),
}));

const CHILD_ID = "comp_child";
const PARENT_ID = "comp_parent";
const CREDIT_ID = "credit-pooled";
const FLAG_KEY = "pooled-credit-flag";
const RATE = 5;

const childKeys = { company_id: "child" };
const parentKeys = { id: PARENT_ID };

type Keys = Record<string, string>;

function wireCompany(id: string, keys: Keys, parentId: string | null, balance: number): Record<string, unknown> {
    return {
        id,
        account_id: "account_XXXX",
        environment_id: "env_XXXX",
        keys,
        billing_product_ids: [],
        plan_ids: [],
        plan_version_ids: [],
        metrics: [],
        traits: [],
        rules: [],
        credit_balances: { [CREDIT_ID]: balance },
        entitlements: [
            {
                feature_id: "feat_pooled",
                feature_key: FLAG_KEY,
                value_type: "credit",
                credit_id: CREDIT_ID,
                credit_remaining: balance,
            },
        ],
        ...(parentId ? { parent_id: parentId } : {}),
    };
}

const wireChild = (balance: number, parentId: string | null = PARENT_ID) =>
    wireCompany(CHILD_ID, childKeys, parentId, balance);
const wireParent = (balance: number) => wireCompany(PARENT_ID, { company_id: "parent" }, null, balance);

const wireCreditFlag = {
    id: `flag_${FLAG_KEY}`,
    account_id: "account_XXXX",
    environment_id: "env_XXXX",
    key: FLAG_KEY,
    default_value: false,
    rules: [
        {
            id: "rule_credit",
            account_id: "account_XXXX",
            environment_id: "env_XXXX",
            name: "credit balance",
            rule_type: "standard",
            priority: 1,
            value: true,
            conditions: [
                {
                    id: "cond_credit",
                    account_id: "account_XXXX",
                    environment_id: "env_XXXX",
                    condition_type: "credit",
                    operator: "lt",
                    resource_ids: [],
                    trait_value: "",
                    credit_id: CREDIT_ID,
                    consumption_rate: RATE,
                },
            ],
            condition_groups: [],
        },
    ],
};

const fullMessage = (company: Record<string, unknown>): DataStreamResp => ({
    entity_type: EntityType.COMPANY,
    message_type: MessageType.FULL,
    data: company,
});

const partialMessage = (id: string, fields: Record<string, unknown>): DataStreamResp => ({
    entity_type: EntityType.COMPANY,
    message_type: MessageType.PARTIAL,
    entity_id: id,
    data: fields,
});

const errorMessage = (keys: Keys): DataStreamResp => ({
    entity_type: EntityType.COMPANY,
    message_type: MessageType.ERROR,
    data: { error: "Company not found", entity_type: EntityType.COMPANY, keys },
});

const flagMessage: DataStreamResp = {
    entity_type: EntityType.FLAG,
    message_type: MessageType.FULL,
    data: wireCreditFlag,
};

const sameKeys = (a: Keys | undefined, b: Keys) => JSON.stringify(a) === JSON.stringify(b);

async function eventually(condition: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for condition");
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

const silentLogger = () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() });

// Answers company requests the way the server does, on a later tick.
function serveCompanies(
    handler: () => (message: DataStreamResp) => Promise<void>,
    answer?: (keys: Keys) => DataStreamResp | undefined,
): Keys[] {
    const requests: Keys[] = [];
    mockWS.sendMessage.mockImplementation(async (message: { data: { entity_type: string; keys?: Keys } }) => {
        if (message.data.entity_type !== EntityType.COMPANY) return;
        const keys = message.data.keys ?? {};
        requests.push(keys);
        const reply = answer?.(keys);
        if (reply) {
            setImmediate(() => void handler()(reply));
        }
    });
    return requests;
}

function latestMessageHandler(): (message: DataStreamResp) => Promise<void> {
    const WSMock = DatastreamWSClient as jest.MockedClass<typeof DatastreamWSClient>;
    return WSMock.mock.calls[WSMock.mock.calls.length - 1][0].messageHandler as (
        message: DataStreamResp,
    ) => Promise<void>;
}

describe("parent companies over the datastream", () => {
    let client: DataStreamClient;
    let companyCache: LocalCache<Schematic.RulesengineCompany>;
    let handle: (message: DataStreamResp) => Promise<void>;
    let requests: Keys[];
    let logger: ReturnType<typeof silentLogger>;

    async function start(answer?: (keys: Keys) => DataStreamResp | undefined): Promise<void> {
        requests = serveCompanies(() => handle, answer);
        await client.start();
        handle = latestMessageHandler();
        await handle(flagMessage);
    }

    const requested = (keys: Keys) => requests.filter((r) => sameKeys(r, keys)).length;
    const awaitRequest = (keys: Keys) => eventually(() => requested(keys) > 0);
    const awaitCached = (keys: Keys) => eventually(async () => (await client.getCachedCompany(keys)) !== null);
    const check = async (keys: Keys = childKeys) => (await client.checkFlag({ company: keys }, FLAG_KEY)).value;
    const stored = (id: string) =>
        companyCache.get(`company:${client.getRulesEngine().getVersionKey()}:${id}`) as Promise<Record<
            string,
            any
        > | null>;

    async function pushChildAndParent(childBalance: number, parentBalance: number): Promise<void> {
        await handle(fullMessage(wireChild(childBalance)));
        await awaitRequest(parentKeys);
        await handle(fullMessage(wireParent(parentBalance)));
        await awaitCached(parentKeys);
    }

    beforeEach(() => {
        jest.clearAllMocks();
        logger = silentLogger();
        companyCache = new LocalCache<Schematic.RulesengineCompany>();
        client = new DataStreamClient({
            apiKey: "test-api-key",
            baseURL: "https://api.schematichq.com",
            logger,
            companyCache,
        });
    });

    afterEach(async () => {
        jest.useRealTimers();
        client.removeAllListeners();
        client.close();
        await new Promise((resolve) => setImmediate(resolve));
    });

    test("a child subscribes to its parent by id", async () => {
        await start();

        await handle(fullMessage(wireChild(2)));

        await awaitRequest(parentKeys);
        expect(mockWS.sendMessage).toHaveBeenCalledWith({
            data: { entity_type: EntityType.COMPANY, keys: { id: PARENT_ID } },
        });
    });

    test("children sharing a parent request it once", async () => {
        await start();

        await Promise.all([
            handle(fullMessage(wireChild(2))),
            handle(fullMessage(wireCompany("comp_sibling", { company_id: "sibling" }, PARENT_ID, 3))),
        ]);
        await awaitRequest(parentKeys);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(requested(parentKeys)).toBe(1);
    });

    test("a pooled check passes when the child alone would fail", async () => {
        await start();
        await handle(fullMessage(wireChild(2)));
        await awaitRequest(parentKeys);

        const flag = await client.getFlag(FLAG_KEY);
        const own = await client.getCompanyWithoutParent(childKeys);
        expect((await client.getRulesEngine().checkFlag(flag!, own)).value).toBe(false);

        await handle(fullMessage(wireParent(100)));
        await awaitCached(parentKeys);

        expect(await check()).toBe(true);
    });

    test("a parent holding only packs pools", async () => {
        await start();
        const parent = {
            ...wireParent(100),
            subscription: {
                id: "sub_parent",
                period_start: "2026-12-01T00:00:00Z",
                period_end: "2027-01-01T00:00:00Z",
            },
        };
        expect(parent).not.toHaveProperty("base_plan_id");
        expect(parent).toMatchObject({ plan_ids: [], plan_version_ids: [] });

        await handle(fullMessage(wireChild(2)));
        await awaitRequest(parentKeys);
        await handle(fullMessage(parent));
        await awaitCached(parentKeys);

        expect(await check()).toBe(true);
    });

    test("the cached child keeps its own credits after a merged evaluation", async () => {
        await start();
        await pushChildAndParent(2, 100);

        expect(await check()).toBe(true);

        const merged = await client.getCompany(childKeys);
        expect(merged.creditBalances[CREDIT_ID]).toBe(102);
        expect(merged.entitlements![0].creditRemaining).toBe(102);

        const child = await stored(CHILD_ID);
        expect(child!.creditBalances[CREDIT_ID]).toBe(2);
        expect(child!.entitlements[0].creditRemaining).toBe(2);
        expect(child!.parentId).toBe(PARENT_ID);
        expect(child).not.toHaveProperty("parent_id");
    });

    test("a parent credit partial changes the child's next evaluation", async () => {
        await start();
        await pushChildAndParent(2, 100);
        expect(await check()).toBe(true);

        await handle(partialMessage(PARENT_ID, { credit_balances: { [CREDIT_ID]: 1 } }));

        expect(await check()).toBe(false);
        expect((await client.getCompany(childKeys)).creditBalances[CREDIT_ID]).toBe(3);
    });

    test("a full child message moving to another parent pools the new parent", async () => {
        const otherParentId = "comp_parent_2";
        const otherParentKeys = { id: otherParentId };
        await start();
        await pushChildAndParent(2, 100);
        expect(await check()).toBe(true);

        await handle(fullMessage(wireChild(2, otherParentId)));
        await awaitRequest(otherParentKeys);
        await handle(fullMessage(wireCompany(otherParentId, { company_id: "parent-2" }, null, 1)));
        await awaitCached(otherParentKeys);

        expect(await check()).toBe(false);
        const company = await client.getCompany(childKeys);
        expect(company.creditBalances[CREDIT_ID]).toBe(3);
        expect(company.entitlements![0].creditRemaining).toBe(3);
    });

    test("a full child message dropping its parent evaluates own credits", async () => {
        await start();
        await pushChildAndParent(2, 100);
        expect(await check()).toBe(true);

        await handle(fullMessage(wireChild(2, null)));

        expect(await check()).toBe(false);
        const company = await client.getCompany(childKeys);
        expect(company).not.toHaveProperty("parentId");
        expect(company.creditBalances[CREDIT_ID]).toBe(2);
        expect(company.entitlements![0].creditRemaining).toBe(2);
    });

    test("a partial child message setting a parent subscribes to it and pools", async () => {
        await start();
        await handle(fullMessage(wireChild(2, null)));
        expect(await check()).toBe(false);

        await handle(partialMessage(CHILD_ID, { parent_id: PARENT_ID }));
        await awaitRequest(parentKeys);
        await handle(fullMessage(wireParent(100)));
        await awaitCached(parentKeys);

        expect(await check()).toBe(true);
    });

    test("a partial child message changing its parent pools the new parent", async () => {
        const otherParentId = "comp_parent_2";
        const otherParentKeys = { id: otherParentId };
        await start();
        await pushChildAndParent(2, 100);

        await handle(partialMessage(CHILD_ID, { parent_id: otherParentId }));
        await awaitRequest(otherParentKeys);
        await handle(fullMessage(wireCompany(otherParentId, { company_id: "parent-2" }, null, 1)));
        await awaitCached(otherParentKeys);

        expect(await check()).toBe(false);
        expect((await client.getCompany(childKeys)).creditBalances[CREDIT_ID]).toBe(3);
    });

    test("a partial child message clearing its parent evaluates own credits", async () => {
        await start();
        await pushChildAndParent(2, 100);
        expect(await check()).toBe(true);

        await handle(partialMessage(CHILD_ID, { parent_id: null }));

        expect(await check()).toBe(false);
        expect(await client.getCompany(childKeys)).not.toHaveProperty("parentId");
        expect(await stored(CHILD_ID)).not.toHaveProperty("parentId");
    });

    test("checkFlag rejects when the server cannot find the parent", async () => {
        await start((keys) => (sameKeys(keys, parentKeys) ? errorMessage(keys) : undefined));
        await handle(fullMessage(wireChild(2)));
        await awaitRequest(parentKeys);

        await expect(client.checkFlag({ company: childKeys }, FLAG_KEY)).rejects.toThrow(PARENT_ID);
    });

    test("checkFlag rejects when the parent request times out", async () => {
        jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
        await start();
        await handle(fullMessage(wireChild(2)));

        const checking = client.checkFlag({ company: childKeys }, FLAG_KEY);
        const rejected = expect(checking).rejects.toThrow(PARENT_ID);
        await jest.advanceTimersByTimeAsync(30_000);

        await rejected;
    });

    test("a company with no parent is unchanged", async () => {
        await start();
        await handle(fullMessage(wireCompany("comp_solo", { company_id: "solo" }, null, 100)));

        expect(await check({ company_id: "solo" })).toBe(true);
        const company = await client.getCompany({ company_id: "solo" });
        expect(company).toEqual(await client.getCompanyWithoutParent({ company_id: "solo" }));
        expect(company).toEqual(await stored("comp_solo"));
        expect(company).not.toHaveProperty("parentId");
        expect(requests).toEqual([]);
    });

    test("a company with no entity keys is cached by id", async () => {
        const id = "comp_keyless";
        await start((keys) =>
            sameKeys(keys, { id }) ? fullMessage({ ...wireCompany(id, {}, null, 0), keys: {} }) : undefined,
        );

        const company = await client.getCompany({ id });

        expect(company.id).toBe(id);
        expect((await client.getCachedCompany({ id }))?.id).toBe(id);
    });
});

describe("parent companies in replicator mode", () => {
    const CACHE_VERSION = "v-test";
    const HEALTH_URL = "http://replicator.test/ready";
    const realFetch = global.fetch;
    let client: DataStreamClient;
    let logger: ReturnType<typeof silentLogger>;

    async function startReplicator(...companies: Record<string, unknown>[]): Promise<void> {
        const companyCache = new LocalCache<Schematic.RulesengineCompany>();
        const flagCache = new LocalCache<Schematic.RulesengineFlag>();
        for (const company of companies) {
            await companyCache.set(
                `company:${CACHE_VERSION}:${company.id}`,
                company as unknown as Schematic.RulesengineCompany,
            );
        }
        await flagCache.set(
            `flags:${CACHE_VERSION}:${FLAG_KEY}`,
            wireCreditFlag as unknown as Schematic.RulesengineFlag,
        );

        client = new DataStreamClient({
            apiKey: "test-api-key",
            logger,
            companyCache,
            flagCache,
            replicatorMode: true,
            replicatorHealthURL: HEALTH_URL,
            replicatorHealthCheck: 60_000,
        });
        await client.start();
        await eventually(() => client.isCacheReady());
    }

    beforeEach(() => {
        jest.clearAllMocks();
        logger = silentLogger();
        global.fetch = jest.fn(
            async () =>
                new Response(JSON.stringify({ ready: true, cache_version: CACHE_VERSION }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                }),
        ) as typeof fetch;
    });

    afterEach(async () => {
        client.removeAllListeners();
        client.close();
        global.fetch = realFetch;
        await new Promise((resolve) => setImmediate(resolve));
    });

    const childIdKeys = { id: CHILD_ID };

    test("merges a cached parent", async () => {
        await startReplicator(wireChild(2), wireParent(100));

        const result = await client.checkFlag({ company: childIdKeys }, FLAG_KEY);

        expect(result.value).toBe(true);
        expect((await client.getCachedCompany(childIdKeys))!.creditBalances[CREDIT_ID]).toBe(102);
        expect((await client.getCompany(childIdKeys)).creditBalances[CREDIT_ID]).toBe(102);
    });

    test("keeps own credits without a cached parent", async () => {
        await startReplicator(wireChild(2));

        const result = await client.checkFlag({ company: childIdKeys }, FLAG_KEY);

        expect(result.value).toBe(false);
        const cached = (await client.getCachedCompany(childIdKeys)) as unknown as Record<string, any>;
        expect(cached.credit_balances[CREDIT_ID]).toBe(2);
        expect(mockWS.sendMessage).not.toHaveBeenCalled();
        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining(`Parent company '${PARENT_ID}' is not cached`),
        );
    });
});

describe("parent companies through SchematicClient", () => {
    const realFetch = global.fetch;
    let client: SchematicClient;
    let handle: (message: DataStreamResp) => Promise<void>;
    let requests: Keys[];

    async function startClient(
        options: Partial<ConstructorParameters<typeof SchematicClient>[0]>,
        answer?: (keys: Keys) => DataStreamResp | undefined,
    ): Promise<void> {
        requests = serveCompanies(() => handle, answer);
        client = new SchematicClient({
            apiKey: "test-api-key",
            logger: silentLogger(),
            useDataStream: true,
            cacheProviders: { flagChecks: [] },
            ...options,
        });
        const datastream = (client as unknown as { datastreamClient: DataStreamClient }).datastreamClient;
        await eventually(() => datastream.getRulesEngine().isInitialized());
        handle = latestMessageHandler();
        await handle(flagMessage);
    }

    beforeEach(() => {
        jest.clearAllMocks();
        global.fetch = jest.fn(async () => new Response("{}", { status: 200 })) as typeof fetch;
    });

    afterEach(async () => {
        jest.useRealTimers();
        await client.close();
        global.fetch = realFetch;
        jest.restoreAllMocks();
    });

    test("a parent fetch that times out falls back to the API", async () => {
        await startClient({});
        const api = jest.spyOn(client.features, "checkFlag").mockImplementation((async () => ({
            data: { flag: FLAG_KEY, value: true, reason: "api" },
        })) as never);
        await handle(fullMessage(wireChild(2)));
        await eventually(() => requests.some((r) => sameKeys(r, parentKeys)));

        jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
        const checking = client.checkFlag({ company: childKeys }, FLAG_KEY);
        await jest.advanceTimersByTimeAsync(30_000);

        expect(await checking).toBe(true);
        expect(api).toHaveBeenCalledTimes(1);
    });

    test("prewarm does not wait on the parent", async () => {
        await startClient({ creditLeases: { mode: "client", sweepIntervalMs: 60_000 } }, (keys) =>
            sameKeys(keys, childKeys) ? fullMessage(wireChild(2)) : undefined,
        );
        const acquire = jest.spyOn(client.credits, "acquireCreditLease").mockImplementation((async () => ({
            data: {
                id: "lse_1",
                companyId: CHILD_ID,
                creditTypeId: CREDIT_ID,
                grantedAmount: 10,
                expiresAt: new Date(Date.now() + 5 * 60_000),
                createdAt: new Date(),
                updatedAt: new Date(),
            },
            params: {},
        })) as never);
        jest.spyOn(client.credits, "releaseCreditLease").mockImplementation((async () => ({})) as never);

        await client.prewarm({ company: childKeys }, [CREDIT_ID]);

        expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ companyId: CHILD_ID }), undefined);
        await eventually(() => requests.some((r) => sameKeys(r, parentKeys)));
    });
});
