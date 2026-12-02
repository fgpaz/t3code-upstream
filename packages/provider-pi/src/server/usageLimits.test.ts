import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ServerProviderModel, ServerProviderUsageLimits } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { EMPTY_PI_MODEL_CAPABILITIES } from "./modelCapabilities.ts";

import {
  bridgeAccountLabel,
  bridgeConfigFileName,
  bridgeLabelPrefix,
  defaultBridgeConfigDir,
  readClaudeBridgeUsageLimits,
  readCodexUsageLimits,
  readGoUsageLimits,
  readPiUsageLimits,
  resolveBridgeConfigDir,
} from "./usageLimits.ts";

const checkedAt = "2026-12-02T10:00:00.000Z";

const model = (subProvider: string): ServerProviderModel => ({
  slug: `${subProvider}/model`,
  name: `${subProvider} model`,
  subProvider,
  isCustom: false,
  capabilities: EMPTY_PI_MODEL_CAPABILITIES,
});

const files = (contents: Readonly<Record<string, string>>) =>
  FileSystem.makeNoop({
    readFileString: (file) =>
      file in contents
        ? Effect.succeed(contents[file]!)
        : Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "readFileString",
              pathOrDescriptor: file,
            }),
          ),
  });

const http = (routes: Readonly<Record<string, unknown>>, seen: Array<string> = []) =>
  HttpClient.make((request) => {
    seen.push(request.url);
    const body = routes[request.url];
    if (body === undefined) {
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 404 })));
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(typeof body === "function" ? body() : body),
      ),
    );
  });

const rejectingHttp = (status: number) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status }))),
  );

const claudeRoutes = {
  "https://api.anthropic.com/api/oauth/usage": {
    five_hour: { utilization: 54, resets_at: "2026-12-02T14:39:00Z" },
    seven_day: { utilization: 18.4, resets_at: "2026-12-09T08:59:00Z" },
    limits: [
      {
        kind: "weekly_scoped",
        percent: 73,
        resets_at: "2026-12-09T08:59:00Z",
        scope: { model: { display_name: "Fable" } },
      },
    ],
  },
};

const codexRoutes = {
  "https://chatgpt.com/backend-api/wham/usage": {
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent: 20,
        reset_at: 1_784_000_000,
        limit_window_seconds: 18_000,
      },
      secondary_window: {
        used_percent: 12,
        reset_at: 1_784_500_000,
        limit_window_seconds: 604_800,
      },
    },
  },
};

const goRoutes = {
  "https://opencode.ai/zen/go/v1/usage": {
    usage: {
      rolling: { percent: 0, resetsAt: "2026-12-02T12:00:00.000Z" },
      weekly: { percent: 10, resetsAt: "2026-12-09T12:00:00.000Z" },
      monthly: { percent: 100, resetsAt: "2027-01-02T12:00:00.000Z" },
    },
  },
};

const authFile = {
  "openai-codex": { type: "oauth", access: "codex-token", accountId: "acct-1" },
  "opencode-go": { type: "api_key", key: "go-key" },
};

const claudeCredentials = JSON.stringify({
  claudeAiOauth: { accessToken: "claude-token" },
});

describe("bridge id → Claude config dir", () => {
  it("keeps one directory per account and reads the per-id config file", () => {
    assert.equal(bridgeConfigFileName("claude-bridge"), "claude-bridge.json");
    assert.equal(bridgeConfigFileName("claude-bridge-work"), "claude-bridge-work.json");

    assert.equal(defaultBridgeConfigDir("claude-bridge", "/home/t"), "/home/t/.claude");
    assert.equal(defaultBridgeConfigDir("claude-bridge-work", "/home/t"), "/home/t/.claude-work");

    assert.equal(
      resolveBridgeConfigDir({
        bridgeId: "claude-bridge",
        globalConfig: { provider: { claudeConfigDir: "/home/t/.claude-personal" } },
        projectConfig: {},
        homeDir: "/home/t",
      }),
      "/home/t/.claude-personal",
    );
    assert.equal(
      resolveBridgeConfigDir({
        bridgeId: "claude-bridge-work",
        globalConfig: { provider: { claudeConfigDir: "/home/t/.claude-personal" } },
        projectConfig: { provider: { claudeConfigDir: "/home/t/.claude-work" } },
        homeDir: "/home/t",
      }),
      "/home/t/.claude-work",
    );

    // pi-claude-bridge declares extra accounts inside claude-bridge.json (accounts[]).
    const shared = {
      provider: { claudeConfigDir: "/home/t/.claude" },
      accounts: [
        { id: "claude-bridge-work", label: "Claude Work", claudeConfigDir: "/home/t/.cw" },
      ],
    };
    assert.equal(
      resolveBridgeConfigDir({
        bridgeId: "claude-bridge-work",
        globalConfig: {},
        projectConfig: {},
        sharedConfigs: [{}, shared],
        homeDir: "/home/t",
      }),
      "/home/t/.cw",
    );
    assert.equal(bridgeAccountLabel("claude-bridge-work", [shared]), "Claude Work");
    assert.equal(bridgeAccountLabel("claude-bridge-other", [shared]), undefined);

    assert.equal(bridgeLabelPrefix("claude-bridge"), "Claude");
    assert.equal(bridgeLabelPrefix("claude-bridge-work"), "Claude Work");
  });
});

describe("Pi sub-provider usage mappings", () => {
  it.effect("reads Claude, Codex, and Go windows with their source labels", () => {
    const seen: Array<string> = [];
    return Effect.gen(function* () {
      const [claude, codex, go] = yield* Effect.all(
        [
          readClaudeBridgeUsageLimits({
            configDir: "/home/t/.claude-personal",
            checkedAt,
            naming: { idPrefix: "claude-bridge", labelPrefix: "Claude" },
          }),
          readCodexUsageLimits({
            authFile: "/home/t/.pi/agent/auth.json",
            checkedAt,
            naming: { idPrefix: "openai-codex", labelPrefix: "Codex" },
          }),
          readGoUsageLimits({
            authFile: "/home/t/.pi/agent/auth.json",
            checkedAt,
            naming: { idPrefix: "opencode-go", labelPrefix: "Go" },
            environment: {},
          }),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        claude.windows.map(({ id, label, usedPercent }) => ({ id, label, usedPercent })),
        [
          { id: "claude-bridge:five_hour", label: "Claude · Session", usedPercent: 54 },
          { id: "claude-bridge:seven_day", label: "Claude · Weekly", usedPercent: 18.4 },
          {
            id: "claude-bridge:seven_day_fable",
            label: "Claude · Weekly · Fable",
            usedPercent: 73,
          },
        ],
      );
      assert.deepEqual(
        codex.windows.map(({ id, label, usedPercent }) => ({ id, label, usedPercent })),
        [
          { id: "openai-codex:primary", label: "Codex · Session", usedPercent: 20 },
          { id: "openai-codex:secondary", label: "Codex · Weekly", usedPercent: 12 },
        ],
      );
      assert.deepEqual(
        go.windows.map(({ id, label, usedPercent }) => ({ id, label, usedPercent })),
        [
          { id: "opencode-go:go_rolling", label: "Go · Session", usedPercent: 0 },
          { id: "opencode-go:go_weekly", label: "Go · Weekly", usedPercent: 10 },
          { id: "opencode-go:go_monthly", label: "Go · Monthly", usedPercent: 100 },
        ],
      );
      return seen;
    }).pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        files({
          "/home/t/.claude-personal/.credentials.json": claudeCredentials,
          "/home/t/.pi/agent/auth.json": JSON.stringify(authFile),
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        http({ ...claudeRoutes, ...codexRoutes, ...goRoutes }, seen),
      ),
      Effect.provide(NodeServices.layer),
    );
  });

  it.effect("only queries sub-providers that Pi discovered models for", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const limits = yield* readPiUsageLimits({
        models: [model("claude-bridge"), model("claude-bridge-work")],
        environment: { HOME: "/home/t" },
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          files({
            "/home/t/.pi/agent/claude-bridge.json": JSON.stringify({
              provider: { claudeConfigDir: "/home/t/.claude-personal" },
            }),
            "/home/t/.pi/agent/claude-bridge-work.json": JSON.stringify({
              provider: { claudeConfigDir: "/home/t/.claude-work" },
            }),
            "/home/t/.claude-personal/.credentials.json": claudeCredentials,
            "/home/t/.claude-work/.credentials.json": claudeCredentials,
          }),
        ),
        Effect.provideService(HttpClient.HttpClient, http(claudeRoutes, seen)),
        Effect.provide(NodeServices.layer),
      );
      assert.deepEqual(seen, [
        "https://api.anthropic.com/api/oauth/usage",
        "https://api.anthropic.com/api/oauth/usage",
      ]);
      assert.deepEqual(
        limits.windows.map((window) => window.label),
        [
          "Claude Work · Session",
          "Claude · Session",
          "Claude Work · Weekly",
          "Claude Work · Weekly · Fable",
          "Claude · Weekly",
          "Claude · Weekly · Fable",
        ],
      );
    }),
  );

  it.effect("reads a second account declared in claude-bridge.json accounts[]", () =>
    Effect.gen(function* () {
      const limits = yield* readPiUsageLimits({
        models: [model("claude-bridge"), model("claude-bridge-work")],
        environment: { HOME: "/home/t" },
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          files({
            "/home/t/.pi/agent/claude-bridge.json": JSON.stringify({
              provider: { claudeConfigDir: "/home/t/.claude-personal" },
              accounts: [
                {
                  id: "claude-bridge-work",
                  label: "Work",
                  claudeConfigDir: "/home/t/.claude-work",
                },
              ],
            }),
            "/home/t/.claude-personal/.credentials.json": claudeCredentials,
            "/home/t/.claude-work/.credentials.json": claudeCredentials,
          }),
        ),
        Effect.provideService(HttpClient.HttpClient, http(claudeRoutes)),
        Effect.provide(NodeServices.layer),
      );
      assert.deepEqual(limits.windows.map((window) => window.label).slice(0, 2), [
        "Work · Session",
        "Claude · Session",
      ]);
    }),
  );

  it.effect("leaves a rejected source unavailable without breaking the panel", () =>
    Effect.gen(function* () {
      const limits: ServerProviderUsageLimits = yield* readPiUsageLimits({
        models: [model("openai-codex"), model("opencode-go")],
        environment: { HOME: "/home/t" },
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          files({ "/home/t/.pi/agent/auth.json": JSON.stringify(authFile) }),
        ),
        Effect.provideService(HttpClient.HttpClient, rejectingHttp(403)),
        Effect.provide(NodeServices.layer),
      );
      assert.equal(limits.windows.length, 0);
      assert.equal(limits.unavailable?.reason, "probeFailed");
    }),
  );

  it.effect("reports a missing login as unsupported", () =>
    Effect.gen(function* () {
      const limits = yield* readCodexUsageLimits({
        authFile: "/home/t/.pi/agent/auth.json",
        checkedAt,
        naming: { idPrefix: "openai-codex", labelPrefix: "Codex" },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, files({})),
        Effect.provideService(HttpClient.HttpClient, http({})),
        Effect.provide(NodeServices.layer),
      );
      assert.deepEqual(limits, {
        checkedAt,
        windows: [],
        unavailable: { reason: "unsupported", message: "No Codex login in Pi's auth store." },
      });
    }),
  );

  it.effect("reports a missing Go key as unsupported", () =>
    Effect.gen(function* () {
      const limits = yield* readGoUsageLimits({
        authFile: "/home/t/.pi/agent/auth.json",
        checkedAt,
        naming: { idPrefix: "opencode-go", labelPrefix: "Go" },
        environment: {},
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, files({})),
        Effect.provideService(HttpClient.HttpClient, http({})),
        Effect.provide(NodeServices.layer),
      );
      assert.deepEqual(limits, {
        checkedAt,
        windows: [],
        unavailable: { reason: "unsupported", message: "No OpenCode Go key in Pi's auth store." },
      });
    }),
  );

  it.effect("reads the Go key from the environment when the store has none", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const limits = yield* readGoUsageLimits({
        authFile: "/home/t/.pi/agent/auth.json",
        checkedAt,
        naming: { idPrefix: "opencode-go", labelPrefix: "Go" },
        environment: { OPENCODE_API_KEY: "env-go-key" },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, files({})),
        Effect.provideService(HttpClient.HttpClient, http(goRoutes, seen)),
        Effect.provide(NodeServices.layer),
      );
      assert.deepEqual(seen, ["https://opencode.ai/zen/go/v1/usage"]);
      assert.equal(limits.windows.length, 3);
    }),
  );
});
