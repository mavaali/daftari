import type { IncomingMessage, ServerResponse } from "node:http";
import { err, ok, type Result } from "../frontmatter/types.js";
import type { RoleConfig } from "../utils/config.js";
import { type IntegrationDistill, prepareIntegrationDistill } from "./distill.js";
import {
  configuredCredential,
  type EngineDeps,
  ensureProviderWebhook,
  type ProviderAdapter,
  type ReconcileOutcome,
  reconcileProvider,
  validateContinuousAdapterCapabilities,
} from "./engine.js";
import { createGoogleDocsAdapter } from "./google.js";
import { createMicrosoftAdapter } from "./microsoft.js";
import { createNotionAdapter } from "./notion.js";
import { createIntegrationQueue } from "./queue.js";
import { appendUnavailableReview } from "./review.js";
import { handleIntegrationRoute, type IntegrationRouteAuthorization } from "./routes.js";
import { readIntegrationState, resolveIntegrationStateKey } from "./state.js";
import { type IntegrationConfig, PROVIDER_NAMES, type ProviderName } from "./types.js";

const WEBHOOK_RENEWAL_LEAD_MILLISECONDS = 24 * 60 * 60 * 1000;
const DEFAULT_SHUTDOWN_TIMEOUT_MILLISECONDS = 5_000;

// The only reconcile failure reasons that may reach the log. A closed set, so an
// error that starts carrying provider data, a path or a secret is logged as
// "unexpected error" instead of leaking.
const LOGGABLE_RECONCILE_REASONS: ReadonlySet<string> = new Set([
  "is already reconciling",
  "is not authorized",
  "cannot refresh expired tokens",
  "token refresh failed",
  "token refresh returned incomplete tokens",
  "discovery failed",
  "returned an invalid source",
  "returned too many sources",
  "returned duplicate source IDs",
  "failed to append integration unavailable review",
  "cannot read integration state envelope",
  "cannot decrypt integration state",
  "cannot write encrypted integration state",
]);

export function reconcileFailureReason(provider: ProviderName, error: Error): string {
  const reason = error.message.replace(`integration provider ${provider} `, "");
  return LOGGABLE_RECONCILE_REASONS.has(reason) ? reason : "unexpected error";
}

export type IntegrationAdapterFactory = (redirectUri: string) => ProviderAdapter;

export interface IntegrationRuntimeAuthorization {
  authorize(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<IntegrationRouteAuthorization | null>;
  admitPublic(request: IncomingMessage, response: ServerResponse): (() => void) | null;
  checkCsrf(request: IncomingMessage): string | null;
}

/** The most recent reconcile cycle's outcome for one provider (R36 last-cycle summary). */
export interface RuntimeReconcileOutcome {
  at: string;
  outcome: ReconcileOutcome;
}

export interface IntegrationRuntime {
  start(localBaseUrl: string): Promise<Result<void, Error>>;
  handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    authorization: IntegrationRuntimeAuthorization,
  ): Promise<boolean>;
  runOnce(): Promise<void>;
  /** Provider-neutral: the last reconcile outcome retained in memory, for a future status route. */
  lastOutcome(provider: ProviderName): RuntimeReconcileOutcome | undefined;
  close(): Promise<void>;
}

export interface ConfiguredIntegrationRuntimeOptions {
  vaultRoot: string;
  config: IntegrationConfig;
  environment: NodeJS.ProcessEnv;
  publicBaseUrl?: string;
  adapterFactories?: Partial<Record<ProviderName, IntegrationAdapterFactory>>;
  now?: () => Date;
  onError?: (message: string) => void;
  /** Ready distill dependency for tests or callers that preflight externally. */
  distill?: IntegrationDistill;
  shutdownTimeoutMilliseconds?: number;
  waitForShutdown?: (cycle: Promise<void>, timeoutMilliseconds: number) => Promise<void>;
  // U19: threaded into createMicrosoftAdapter so U17's resolveEnrollment/
  // estimateEnrollment compute real readers/ratifiers (RBAC role→collection
  // config) and estimateEnrollment can emit a USD estimate, in production —
  // not just in tests that construct the adapter directly.
  /** The config-declared RBAC role table (`.daftari/config.yaml` `roles:`). */
  roles?: Record<string, RoleConfig>;
  /** `distill.estimated_usd_per_call` (R39), forwarded unchanged. */
  estimatedUsdPerCall?: number;
}

function defaultFactories(
  config: IntegrationConfig,
  roles: Record<string, RoleConfig> | undefined,
  estimatedUsdPerCall: number | undefined,
): Record<ProviderName, IntegrationAdapterFactory> {
  return {
    google: (redirectUri) => createGoogleDocsAdapter({ redirectUri }),
    notion: (redirectUri) => createNotionAdapter({ redirectUri }),
    m365: (redirectUri) => {
      // configuredProviders() only calls this factory for a provider present
      // in config, so config.m365 is guaranteed here; the runtime
      // construction path (start()) already validated its clientId/secret
      // env vars before any factory runs.
      if (config.m365 === undefined) {
        throw new Error("m365 integration is not configured");
      }
      return createMicrosoftAdapter({
        redirectUri,
        config: config.m365,
        roles,
        estimatedUsdPerCall,
      });
    },
  };
}

function configuredProviders(config: IntegrationConfig): ProviderName[] {
  return PROVIDER_NAMES.filter((provider) => config[provider] !== undefined);
}

function callbackUrl(baseUrl: string, provider: ProviderName): string {
  return integrationEndpoint(baseUrl, provider, "callback");
}

function webhookUrl(baseUrl: string, provider: ProviderName): string {
  return integrationEndpoint(baseUrl, provider, "webhook");
}

function integrationEndpoint(baseUrl: string, provider: ProviderName, leaf: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `${parsed.pathname.replace(/\/$/, "")}/integrations/${provider}/${leaf}`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function routePrefix(baseUrl: string): string {
  const pathname = new URL(baseUrl).pathname.replace(/\/$/, "");
  return pathname === "/" ? "" : pathname;
}

function routedIntegrationUrl(url: URL, prefix: string): URL | null {
  const integrationRoot = `${prefix}/integrations/`;
  if (!url.pathname.startsWith(integrationRoot)) return null;
  const routed = new URL(url);
  routed.pathname = url.pathname.slice(prefix.length);
  return routed;
}

function validateBaseUrl(value: string): Result<string, Error> {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return err(new Error("integration callback base URL must use HTTP or HTTPS"));
    }
    return ok(parsed.toString().replace(/\/$/, ""));
  } catch {
    return err(new Error("integration callback base URL is invalid"));
  }
}

async function boundedShutdownWait(
  cycle: Promise<void>,
  timeoutMilliseconds: number,
): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      cycle,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMilliseconds);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export function createConfiguredIntegrationRuntime(
  options: ConfiguredIntegrationRuntimeOptions,
): Result<IntegrationRuntime, Error> {
  if (options.publicBaseUrl !== undefined) {
    try {
      const publicUrl = new URL(options.publicBaseUrl);
      if (
        publicUrl.protocol !== "https:" ||
        publicUrl.username ||
        publicUrl.password ||
        publicUrl.search ||
        publicUrl.hash
      ) {
        return err(new Error("integration public base URL must be an absolute HTTPS URL"));
      }
    } catch {
      return err(new Error("integration public base URL must be an absolute HTTPS URL"));
    }
  }
  const providers = configuredProviders(options.config);
  const stateKey = resolveIntegrationStateKey(options.config.encryptionKeyEnv, options.environment);
  if (!stateKey.ok) return stateKey;
  const encryptionKey = stateKey.value;
  const readableState = readIntegrationState(options.vaultRoot, encryptionKey);
  if (!readableState.ok) return readableState;
  for (const provider of providers) {
    const providerConfig = options.config[provider];
    if (providerConfig === undefined) continue;
    const clientId = configuredCredential(
      options.environment,
      providerConfig.clientIdEnv,
      `${provider} OAuth client ID`,
    );
    if (!clientId.ok) return clientId;
    const clientSecret = configuredCredential(
      options.environment,
      providerConfig.clientSecretEnv,
      `${provider} OAuth client secret`,
    );
    if (!clientSecret.ok) return clientSecret;
  }
  const preparedDistill =
    options.distill === undefined
      ? prepareIntegrationDistill(options.vaultRoot)
      : ok(options.distill);
  if (!preparedDistill.ok) return preparedDistill;

  const queue = createIntegrationQueue(options.vaultRoot, options.now);
  const readableQueue = queue.pending();
  if (!readableQueue.ok) return readableQueue;
  const factories = {
    ...defaultFactories(options.config, options.roles, options.estimatedUsdPerCall),
    ...options.adapterFactories,
  };
  const now = options.now ?? (() => new Date());
  const onError = options.onError ?? (() => undefined);
  const waitForShutdown = options.waitForShutdown ?? boundedShutdownWait;
  let adapters: ProviderAdapter[] = [];
  let engineDeps: EngineDeps | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let currentCycle: Promise<void> | undefined;
  let rerunRequested = false;
  let routeBaseUrl: string | undefined;
  let integrationRoutePrefix =
    options.publicBaseUrl === undefined ? "" : routePrefix(options.publicBaseUrl);
  let started = false;
  let closing = false;
  const lastOutcomes = new Map<ProviderName, RuntimeReconcileOutcome>();

  function retainOutcome(provider: ProviderName, outcome: ReconcileOutcome): void {
    lastOutcomes.set(provider, { at: now().toISOString(), outcome });
  }

  // A provider that is configured but never authorized is a setup state, not a
  // failing sync: say so once per disconnection instead of failing every poll.
  // An unreadable state file is left to reconcileProvider, which reports why.
  const reportedNotConnected = new Set<ProviderName>();
  function isConnected(provider: ProviderName): boolean {
    const state = readIntegrationState(options.vaultRoot, encryptionKey);
    if (!state.ok || state.value.providers[provider] !== undefined) {
      reportedNotConnected.delete(provider);
      return true;
    }
    if (!reportedNotConnected.has(provider)) {
      reportedNotConnected.add(provider);
      onError(
        `integration ${provider} is configured but not connected, so nothing is synced; ` +
          `connect it (see docs/integrations.md) or remove it from .daftari/config.yaml ` +
          `(not repeated until this changes)`,
      );
    }
    return false;
  }

  function reportReconcileFailure(provider: ProviderName, error: Error): void {
    onError(`integration ${provider} reconcile failed: ${reconcileFailureReason(provider, error)}`);
  }

  async function cycle(): Promise<void> {
    const deps = engineDeps;
    if (deps === undefined) return;
    const attemptedProviders = new Set<ProviderName>();
    const drained = await queue.drain(async (batch) => {
      attemptedProviders.add(batch.provider);
      const adapter = adapters.find((candidate) => candidate.name === batch.provider);
      if (adapter === undefined) return err(new Error("integration queue provider is unavailable"));
      // Drop the event rather than fail the drain on every poll: connecting
      // starts with a full discovery, which covers whatever it pointed at.
      if (!isConnected(adapter.name)) return ok(undefined);
      const reconciled = await reconcileProvider(options.vaultRoot, adapter, deps, batch.hint);
      if (!reconciled.ok) {
        reportReconcileFailure(adapter.name, reconciled.error);
        return reconciled;
      }
      retainOutcome(adapter.name, reconciled.value);
      if (reconciled.value.failedSourceIds.length > 0) {
        const count = reconciled.value.failedSourceIds.length;
        onError(
          `integration ${adapter.name} reconcile incomplete (${count} source${count === 1 ? "" : "s"})`,
        );
      }
      return ok(undefined);
    });
    if (!drained.ok) onError("integration queue drain failed");

    for (const adapter of adapters) {
      if (!attemptedProviders.has(adapter.name)) {
        if (!isConnected(adapter.name)) continue;
        const reconciled = await reconcileProvider(options.vaultRoot, adapter, deps);
        if (!reconciled.ok) {
          reportReconcileFailure(adapter.name, reconciled.error);
          continue;
        }
        retainOutcome(adapter.name, reconciled.value);
        if (reconciled.value.failedSourceIds.length > 0) {
          const count = reconciled.value.failedSourceIds.length;
          onError(
            `integration ${adapter.name} reconcile incomplete (${count} source${count === 1 ? "" : "s"})`,
          );
        }
      }
      if (options.publicBaseUrl === undefined) continue;
      if (adapter.webhookSetup === "manual") continue;
      const instant = now();
      const ensured = await ensureProviderWebhook(
        options.vaultRoot,
        adapter,
        {
          callbackUrl: webhookUrl(options.publicBaseUrl, adapter.name),
          now: instant,
          renewBefore: new Date(instant.getTime() + WEBHOOK_RENEWAL_LEAD_MILLISECONDS),
        },
        deps,
      );
      if (!ensured.ok) onError(`integration ${adapter.name} webhook renewal failed`);
    }
  }

  function runOnce(): Promise<void> {
    if (!started || closing) return Promise.resolve();
    if (currentCycle !== undefined) {
      rerunRequested = true;
      return currentCycle;
    }
    currentCycle = (async () => {
      do {
        rerunRequested = false;
        await cycle();
      } while (rerunRequested && !closing);
    })()
      .catch(() => onError("integration cycle failed"))
      .finally(() => {
        currentCycle = undefined;
      });
    return currentCycle;
  }

  return ok({
    async start(localBaseUrl) {
      if (started || closing) return err(new Error("integration runtime is already started"));
      const fallback = validateBaseUrl(localBaseUrl);
      if (!fallback.ok) return fallback;
      const resolvedRouteBaseUrl = options.publicBaseUrl ?? fallback.value;
      routeBaseUrl = resolvedRouteBaseUrl;
      integrationRoutePrefix = routePrefix(resolvedRouteBaseUrl);
      adapters = [];
      for (const provider of providers) {
        const factory = factories[provider];
        if (factory === undefined) {
          return err(new Error(`integration provider ${provider} has no adapter factory`));
        }
        try {
          adapters.push(factory(callbackUrl(resolvedRouteBaseUrl, provider)));
        } catch {
          return err(new Error("integration adapter construction failed"));
        }
      }
      for (const adapter of adapters) {
        const capability = validateContinuousAdapterCapabilities(adapter, {
          webhooksRequired: options.publicBaseUrl !== undefined,
        });
        if (!capability.ok) return capability;
      }
      engineDeps = {
        config: options.config,
        environment: options.environment,
        adapters: Object.fromEntries(adapters.map((adapter) => [adapter.name, adapter])),
        now,
        distill: preparedDistill.value,
        recordUnavailable: (event) => appendUnavailableReview(options.vaultRoot, event),
      };
      closing = false;
      started = true;
      interval = setInterval(() => {
        void runOnce();
      }, options.config.pollingIntervalMinutes * 60_000);
      interval.unref();
      void runOnce();
      return ok(undefined);
    },

    async handle(request, response, url, authorization) {
      const routedUrl = routedIntegrationUrl(url, integrationRoutePrefix);
      if (routedUrl === null) return false;
      if (!started || engineDeps === undefined || routeBaseUrl === undefined) {
        response.writeHead(503, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify({ error: "integration_runtime_unavailable" }));
        return true;
      }
      return handleIntegrationRoute(request, response, routedUrl, {
        vaultRoot: options.vaultRoot,
        config: options.config,
        environment: options.environment,
        adapters: engineDeps.adapters,
        engineDeps,
        queue,
        publicBaseUrl: options.publicBaseUrl,
        authorize: authorization.authorize,
        admitPublic: authorization.admitPublic,
        checkCsrf: authorization.checkCsrf,
        lastOutcome: (p) => lastOutcomes.get(p),
        onError,
        wake: () => {
          if (closing || !started) return;
          queueMicrotask(() => {
            void runOnce();
          });
        },
      });
    },

    runOnce,

    lastOutcome(provider) {
      return lastOutcomes.get(provider);
    },

    async close() {
      closing = true;
      started = false;
      rerunRequested = false;
      if (interval !== undefined) clearInterval(interval);
      interval = undefined;
      const activeCycle = currentCycle;
      if (activeCycle !== undefined) {
        await waitForShutdown(
          activeCycle,
          options.shutdownTimeoutMilliseconds ?? DEFAULT_SHUTDOWN_TIMEOUT_MILLISECONDS,
        );
      }
    },
  });
}
