// Plan usage windows for the sub-providers Pi exposes, read from Pi's own auth
// store and extension config and namespaced per source. Mappers stay local until
// another provider needs them.
import type {
  ServerProviderModel,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const SOURCE_TIMEOUT = "5 seconds";
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

const CODEX_PROVIDER_ID = "openai-codex";
const GO_PROVIDER_ID = "opencode-go";
/** The Claude bridge registers this id; a second account appends its own suffix. */
const PI_CLAUDE_BRIDGE_PROVIDER_ID = "claude-bridge";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;

/**
 * Labels are prefixed per sub-provider ("Claude · Session") and ids namespaced
 * per source, so several sources can share one provider snapshot.
 */
interface UsageLimitsNaming {
  readonly labelPrefix?: string | undefined;
  readonly idPrefix?: string | undefined;
}

function labelWith(naming: UsageLimitsNaming | undefined, label: string): string {
  const prefix = naming?.labelPrefix?.trim();
  return prefix ? `${prefix} · ${label}` : label;
}

function idWith(naming: UsageLimitsNaming | undefined, id: string): string {
  const prefix = naming?.idPrefix?.trim();
  return prefix ? `${prefix}:${id}` : id;
}

function isoFromEpochSeconds(value: number | null | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const decodeUnknownRecord = Schema.decodeUnknownOption(UnknownRecord);
const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const ClaudeCredentials = Schema.Struct({
  claudeAiOauth: Schema.optionalKey(
    Schema.Struct({ accessToken: Schema.optionalKey(Schema.String) }),
  ),
});

const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  five_hour: Schema.optionalKey(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optionalKey(Schema.NullOr(ClaudeWindow)),
  limits: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        percent: Schema.optionalKey(Schema.NullOr(Schema.Number)),
        resets_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
        scope: Schema.optionalKey(
          Schema.NullOr(
            Schema.Struct({
              model: Schema.optionalKey(
                Schema.NullOr(Schema.Struct({ display_name: Schema.String })),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

const CodexWindow = Schema.Struct({
  used_percent: Schema.Number,
  reset_at: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  limit_window_seconds: Schema.optionalKey(Schema.Number),
});
const CodexUsage = Schema.Struct({
  plan_type: Schema.optionalKey(Schema.String),
  rate_limit: Schema.NullOr(
    Schema.Struct({
      primary_window: Schema.optionalKey(Schema.NullOr(CodexWindow)),
      secondary_window: Schema.optionalKey(Schema.NullOr(CodexWindow)),
    }),
  ),
});

const GoUsage = Schema.Struct({
  usage: Schema.Struct({
    rolling: Schema.Struct({ percent: Schema.Finite, resetsAt: Schema.String }),
    weekly: Schema.Struct({ percent: Schema.Finite, resetsAt: Schema.String }),
    monthly: Schema.Struct({ percent: Schema.Finite, resetsAt: Schema.String }),
  }),
});

const PiAuthEntry = Schema.Struct({ key: Schema.optionalKey(Schema.String) });
const decodePiAuthEntry = Schema.decodeUnknownOption(PiAuthEntry);
const CodexAuthEntry = Schema.Struct({
  access: Schema.optionalKey(Schema.String),
  accountId: Schema.optionalKey(Schema.String),
});
const decodeCodexAuthEntry = Schema.decodeUnknownOption(CodexAuthEntry);

const decodeClaudeCredentials = Schema.decodeUnknownOption(
  Schema.fromJsonString(ClaudeCredentials),
);

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

const CLAUDE_LIMITS: Readonly<
  Record<string, Pick<ServerProviderUsageWindow, "kind" | "label" | "windowDurationMins">>
> = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
};

function claudeWindow(
  naming: UsageLimitsNaming | undefined,
  id: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window = CLAUDE_LIMITS[id]!;
  return {
    id: idWith(naming, id),
    ...window,
    label: labelWith(naming, window.label),
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

const SCOPED_WINDOW_PREFIX = "seven_day_";
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

function scopedClaudeWindow(
  naming: UsageLimitsNaming | undefined,
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  return {
    id: idWith(naming, `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`),
    kind: "weekly",
    label: labelWith(naming, `Weekly · ${displayName}`),
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** Model-scoped weekly allowances arrive as `limits[]` entries of kind `weekly_scoped`. */
function claudeUsageToLimits(input: {
  readonly usage: typeof ClaudeUsage.Type;
  readonly checkedAt: string;
  readonly naming: UsageLimitsNaming | undefined;
}): ServerProviderUsageLimits {
  const { usage, checkedAt, naming } = input;
  const windows: ServerProviderUsageWindow[] = [];
  for (const id of Object.keys(CLAUDE_LIMITS)) {
    const window = usage[id as "five_hour" | "seven_day"];
    if (!window || typeof window.utilization !== "number") continue;
    windows.push(claudeWindow(naming, id, window.utilization, isoFromString(window.resets_at)));
  }
  for (const limit of usage.limits ?? []) {
    if (limit.kind !== "weekly_scoped") continue;
    const displayName = limit.scope?.model?.display_name;
    if (!displayName || typeof limit.percent !== "number") continue;
    windows.push(
      scopedClaudeWindow(naming, displayName, limit.percent, isoFromString(limit.resets_at)),
    );
  }
  return makeUsageLimits({ checkedAt, windows });
}

function kindForDuration(mins: number): ServerProviderUsageWindow["kind"] {
  if (mins >= MONTH_MINS) return "monthly";
  if (mins >= WEEK_MINS) return "weekly";
  return "session";
}

function labelForKind(kind: ServerProviderUsageWindow["kind"]): string {
  return kind === "session" ? "Session" : kind === "weekly" ? "Weekly" : "Monthly";
}

/** `primary`/`secondary` are positions; without a duration the paid plans use 5-hour/weekly windows. */
function codexUsageToLimits(input: {
  readonly usage: typeof CodexUsage.Type;
  readonly checkedAt: string;
  readonly naming: UsageLimitsNaming | undefined;
}): ServerProviderUsageLimits {
  const { usage, checkedAt, naming } = input;
  const isMonthlyPlan = usage.plan_type === "free" || usage.plan_type === "go";
  const positions = [
    ["primary", usage.rate_limit?.primary_window, isMonthlyPlan ? MONTH_MINS : SESSION_MINS],
    ["secondary", usage.rate_limit?.secondary_window, WEEK_MINS],
  ] as const;
  const windows: ServerProviderUsageWindow[] = [];
  for (const [id, window, fallbackMins] of positions) {
    if (!window || !Number.isFinite(window.used_percent)) continue;
    const windowDurationMins =
      typeof window.limit_window_seconds === "number"
        ? window.limit_window_seconds / 60
        : fallbackMins;
    const kind = kindForDuration(windowDurationMins);
    const resetsAt = isoFromEpochSeconds(window.reset_at);
    windows.push({
      id: idWith(naming, id),
      kind,
      label: labelWith(naming, labelForKind(kind)),
      usedPercent: clampPercent(window.used_percent),
      windowDurationMins,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return makeUsageLimits({ checkedAt, windows });
}

function goUsageToLimits(input: {
  readonly usage: typeof GoUsage.Type;
  readonly checkedAt: string;
  readonly naming: UsageLimitsNaming | undefined;
}): ServerProviderUsageLimits {
  const { usage, checkedAt, naming } = input;
  const window = (
    id: "rolling" | "weekly" | "monthly",
    kind: ServerProviderUsageWindow["kind"],
    label: string,
    source: { readonly percent: number; readonly resetsAt: string },
    windowDurationMins?: number,
  ): ServerProviderUsageWindow => {
    const resetsAt = isoFromString(source.resetsAt);
    return {
      id: idWith(naming, `go_${id}`),
      kind,
      label: labelWith(naming, label),
      ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
      usedPercent: clampPercent(source.percent),
      ...(resetsAt ? { resetsAt } : {}),
    };
  };
  return makeUsageLimits({
    checkedAt,
    windows: [
      window("rolling", "session", "Session", usage.usage.rolling, SESSION_MINS),
      window("weekly", "weekly", "Weekly", usage.usage.weekly, WEEK_MINS),
      window("monthly", "monthly", "Monthly", usage.usage.monthly),
    ],
  });
}

/**
 * pi-claude-bridge declares extra accounts inside `claude-bridge.json`:
 * `{ "accounts": [{ "id", "label", "claudeConfigDir" }] }`. Returns the entry for `bridgeId`.
 */
function accountFromConfig(
  config: unknown,
  bridgeId: string,
): { readonly claudeConfigDir?: string; readonly label?: string } | undefined {
  const record = decodeUnknownRecord(config);
  if (Option.isNone(record)) return undefined;
  const accounts = record.value.accounts;
  if (!Array.isArray(accounts)) return undefined;
  for (const entry of accounts) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, label, claudeConfigDir } = entry as Record<string, unknown>;
    if (nonEmpty(id) !== bridgeId) continue;
    const dir = nonEmpty(claudeConfigDir);
    const name = nonEmpty(label);
    return { ...(dir ? { claudeConfigDir: dir } : {}), ...(name ? { label: name } : {}) };
  }
  return undefined;
}

function configDirFromConfig(config: unknown, bridgeId?: string): string | undefined {
  if (bridgeId !== undefined && bridgeId !== PI_CLAUDE_BRIDGE_PROVIDER_ID) {
    return accountFromConfig(config, bridgeId)?.claudeConfigDir;
  }
  const record = decodeUnknownRecord(config);
  if (Option.isNone(record)) return undefined;
  const provider = record.value.provider;
  if (typeof provider !== "object" || provider === null) return undefined;
  const value = (provider as { readonly claudeConfigDir?: unknown }).claudeConfigDir;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** The base bridge reads `claude-bridge.json`; a second account appends its suffix. */
export function bridgeConfigFileName(bridgeId: string): string {
  return bridgeId === PI_CLAUDE_BRIDGE_PROVIDER_ID ? "claude-bridge.json" : `${bridgeId}.json`;
}

/** Label declared for an account in `claude-bridge.json`, project file first. */
export function bridgeAccountLabel(
  bridgeId: string,
  configs: ReadonlyArray<unknown>,
): string | undefined {
  for (const config of configs) {
    const label = accountFromConfig(config, bridgeId)?.label;
    if (label) return label;
  }
  return undefined;
}

/** Display prefix per bridge id: `Claude` and `Claude Work`. */
export function bridgeLabelPrefix(bridgeId: string): string {
  const suffix = bridgeId.slice(PI_CLAUDE_BRIDGE_PROVIDER_ID.length).replace(/^-+/, "");
  if (suffix.length === 0) return "Claude";
  return `Claude ${suffix.charAt(0).toUpperCase()}${suffix.slice(1)}`;
}

/** A bridge with no configured directory keeps its account's own Claude config dir. */
export function defaultBridgeConfigDir(bridgeId: string, homeDir: string): string {
  const suffix = bridgeId.slice(PI_CLAUDE_BRIDGE_PROVIDER_ID.length).replace(/^-+/, "");
  return suffix.length === 0 ? `${homeDir}/.claude` : `${homeDir}/.claude-${suffix}`;
}

/**
 * Bridge id → Claude config dir: the project override wins over the global
 * file, which wins over the per-bridge default. Two accounts never share a dir.
 */
export function resolveBridgeConfigDir(input: {
  readonly bridgeId: string;
  readonly globalConfig: unknown;
  readonly projectConfig: unknown;
  /** `claude-bridge.json` (project, then global), where pi-claude-bridge declares accounts[]. */
  readonly sharedConfigs?: ReadonlyArray<unknown>;
  readonly homeDir: string;
}): string {
  const fromAccounts = (input.sharedConfigs ?? [])
    .map((config) => configDirFromConfig(config, input.bridgeId))
    .find((dir) => dir !== undefined);
  return (
    fromAccounts ??
    configDirFromConfig(input.projectConfig) ??
    configDirFromConfig(input.globalConfig) ??
    defaultBridgeConfigDir(input.bridgeId, input.homeDir)
  );
}

function expandTilde(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  return value.startsWith("~/") ? `${homeDir}/${value.slice(2)}` : value;
}

function unavailable(
  checkedAt: string,
  reason: "unsupported" | "probeFailed",
  message?: string,
): ServerProviderUsageLimits {
  return makeUnavailableUsageLimits({
    checkedAt,
    reason,
    ...(message === undefined ? {} : { message }),
  });
}

const readFileOrEmpty = Effect.fn("readFileOrEmpty")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
    }),
  );
});

const readJsonFile = (file: string) =>
  readFileOrEmpty(file).pipe(
    Effect.map((contents) =>
      contents.length === 0 ? {} : Option.getOrElse(decodeJsonRecord(contents), () => ({})),
    ),
    Effect.orElseSucceed(() => ({})),
  );

const isAuthRejection = (status: number) => status === 401 || status === 403;

/** Reads `<configDir>/.credentials.json`, the login Claude Code keeps for that account. */
export const readClaudeBridgeUsageLimits = Effect.fn("readClaudeBridgeUsageLimits")(
  function* (input: {
    readonly configDir: string;
    readonly checkedAt: string;
    readonly naming: UsageLimitsNaming;
  }) {
    const { configDir, checkedAt, naming } = input;
    return yield* Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "darwin") {
        return unavailable(
          checkedAt,
          "unsupported",
          "Claude keeps this login in the macOS keychain.",
        );
      }
      const path = yield* Path.Path;
      const contents = yield* readFileOrEmpty(path.join(configDir, ".credentials.json"));
      const credentials = decodeClaudeCredentials(contents);
      const token = Option.isSome(credentials)
        ? credentials.value.claudeAiOauth?.accessToken?.trim()
        : undefined;
      if (!token) {
        return unavailable(checkedAt, "unsupported", `No Claude login in ${configDir}.`);
      }
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        HttpClientRequest.get(CLAUDE_USAGE_URL).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${token}`,
            "anthropic-beta": "oauth-2025-04-20",
            // The OAuth usage endpoint can return 429 without a Claude Code user agent.
            "user-agent": "claude-code/2.1.273",
          }),
        ),
      );
      if (isAuthRejection(response.status)) {
        return unavailable(checkedAt, "unsupported", "Claude rejected the stored login.");
      }
      const usage = yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ClaudeUsage)),
      );
      return claudeUsageToLimits({ usage, checkedAt, naming });
    }).pipe(
      Effect.timeout(SOURCE_TIMEOUT),
      Effect.orElseSucceed(() =>
        unavailable(checkedAt, "probeFailed", "Claude usage could not be read."),
      ),
    );
  },
);

/** Pi stores Codex OAuth credentials in `~/.pi/agent/auth.json`. */
export const readCodexUsageLimits = Effect.fn("readCodexUsageLimits")(function* (input: {
  readonly authFile: string;
  readonly checkedAt: string;
  readonly naming: UsageLimitsNaming;
}) {
  const { authFile, checkedAt, naming } = input;
  return yield* Effect.gen(function* () {
    const auth = yield* readJsonFile(authFile);
    const entry = decodeCodexAuthEntry((auth as Record<string, unknown>)[CODEX_PROVIDER_ID]);
    const token = Option.isSome(entry) ? entry.value.access?.trim() : undefined;
    if (!token) {
      return unavailable(checkedAt, "unsupported", "No Codex login in Pi's auth store.");
    }
    const accountId = Option.isSome(entry) ? entry.value.accountId?.trim() : undefined;
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(CODEX_USAGE_URL).pipe(
        HttpClientRequest.setHeaders({
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "openai-beta": "codex-1",
          originator: "Codex Desktop",
          ...(accountId ? { "chatgpt-account-id": accountId } : {}),
        }),
      ),
    );
    if (isAuthRejection(response.status)) {
      return unavailable(checkedAt, "unsupported", "Codex rejected the stored login.");
    }
    const usage = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(CodexUsage)),
    );
    return codexUsageToLimits({ usage, checkedAt, naming });
  }).pipe(
    Effect.timeout(SOURCE_TIMEOUT),
    Effect.orElseSucceed(() =>
      unavailable(checkedAt, "probeFailed", "Codex usage could not be read."),
    ),
  );
});

/** A Go key can also come from `OPENCODE_API_KEY`; the stored credential wins, as in Pi. */
export const readGoUsageLimits = Effect.fn("readGoUsageLimits")(function* (input: {
  readonly authFile: string;
  readonly checkedAt: string;
  readonly naming: UsageLimitsNaming;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const { authFile, checkedAt, naming, environment } = input;
  return yield* Effect.gen(function* () {
    const auth = yield* readJsonFile(authFile);
    const entry = decodePiAuthEntry((auth as Record<string, unknown>)[GO_PROVIDER_ID]);
    const key =
      (Option.isSome(entry) ? entry.value.key?.trim() : undefined) ??
      environment.OPENCODE_API_KEY?.trim();
    if (!key) {
      return unavailable(checkedAt, "unsupported", "No OpenCode Go key in Pi's auth store.");
    }
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(GO_USAGE_URL).pipe(HttpClientRequest.bearerToken(key)),
    );
    // A valid Zen key can exist without a Go subscription.
    if (response.status === 403) {
      return unavailable(checkedAt, "unsupported", "This OpenCode key has no Go subscription.");
    }
    if (isAuthRejection(response.status)) {
      return unavailable(checkedAt, "unsupported", "OpenCode rejected the stored key.");
    }
    const usage = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(GoUsage)),
    );
    return goUsageToLimits({ usage, checkedAt, naming });
  }).pipe(
    Effect.timeout(SOURCE_TIMEOUT),
    Effect.orElseSucceed(() =>
      unavailable(checkedAt, "probeFailed", "OpenCode Go usage could not be read."),
    ),
  );
});

type PiUsageSource = "claude" | "codex" | "go";

/** The sub-providers whose limits this probe knows how to read. */
function piUsageSourceForSubProvider(subProvider: string | undefined): PiUsageSource | undefined {
  if (!subProvider) return undefined;
  if (subProvider === PI_CLAUDE_BRIDGE_PROVIDER_ID) return "claude";
  if (subProvider.startsWith(`${PI_CLAUDE_BRIDGE_PROVIDER_ID}-`)) return "claude";
  if (subProvider === CODEX_PROVIDER_ID) return "codex";
  if (subProvider === GO_PROVIDER_ID) return "go";
  return undefined;
}

/** True when Pi discovered a model whose usage this probe can read. */
export function hasPiUsageSources(models: ReadonlyArray<ServerProviderModel>): boolean {
  return models.some((model) => piUsageSourceForSubProvider(model.subProvider) !== undefined);
}

function sourceNaming(idPrefix: string, labelPrefix: string): UsageLimitsNaming {
  return { idPrefix, labelPrefix };
}

/**
 * Reads every sub-provider that has models in Pi's own discovery. A source with
 * no credential or a rejected one is left unavailable without failing the probe.
 */
export const readPiUsageLimits = Effect.fn("readPiUsageLimits")(function* (input: {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly projectCwd?: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const path = yield* Path.Path;
  const homeDir = input.environment.HOME || (yield* HostProcess.HomeDirectory);
  const agentDir = input.environment.PI_CODING_AGENT_DIR || path.join(homeDir, ".pi", "agent");
  const authFile = path.join(agentDir, "auth.json");
  const subProviders = new Set(
    input.models
      .map((model) => model.subProvider)
      .filter(
        (provider): provider is string => typeof provider === "string" && provider.length > 0,
      ),
  );

  const bridgeIds = [...subProviders]
    .filter((provider) => piUsageSourceForSubProvider(provider) === "claude")
    .toSorted();

  const reads: Array<
    Effect.Effect<
      ServerProviderUsageLimits,
      never,
      FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
    >
  > = [];

  for (const bridgeId of bridgeIds) {
    const fileName = bridgeConfigFileName(bridgeId);
    const globalConfig = yield* readJsonFile(path.join(agentDir, fileName));
    const projectConfig =
      input.projectCwd === undefined
        ? {}
        : yield* readJsonFile(path.join(input.projectCwd, ".pi", fileName));
    const sharedConfigs =
      bridgeId === PI_CLAUDE_BRIDGE_PROVIDER_ID
        ? []
        : [
            input.projectCwd === undefined
              ? {}
              : yield* readJsonFile(path.join(input.projectCwd, ".pi", "claude-bridge.json")),
            yield* readJsonFile(path.join(agentDir, "claude-bridge.json")),
          ];
    const configDir = expandTilde(
      resolveBridgeConfigDir({ bridgeId, globalConfig, projectConfig, sharedConfigs, homeDir }),
      homeDir,
    );
    reads.push(
      readClaudeBridgeUsageLimits({
        configDir,
        checkedAt,
        naming: sourceNaming(
          bridgeId,
          bridgeAccountLabel(bridgeId, sharedConfigs) ?? bridgeLabelPrefix(bridgeId),
        ),
      }),
    );
  }
  if (subProviders.has(CODEX_PROVIDER_ID)) {
    reads.push(
      readCodexUsageLimits({
        authFile,
        checkedAt,
        naming: sourceNaming(CODEX_PROVIDER_ID, "Codex"),
      }),
    );
  }
  if (subProviders.has(GO_PROVIDER_ID)) {
    reads.push(
      readGoUsageLimits({
        authFile,
        checkedAt,
        naming: sourceNaming(GO_PROVIDER_ID, "Go"),
        environment: input.environment,
      }),
    );
  }

  if (reads.length === 0) {
    return unavailable(checkedAt, "unsupported", "Pi shows no sub-provider with usage limits.");
  }

  const results = yield* Effect.forEach(reads, (read) => read, { concurrency: "unbounded" });
  const windows = results.flatMap((result) => result.windows);
  if (windows.length > 0) {
    return makeUsageLimits({ checkedAt, windows });
  }
  return unavailable(checkedAt, "probeFailed", "Pi could not read any sub-provider's usage.");
});
