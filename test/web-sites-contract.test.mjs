// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Sites page, `GET /_dashboard/sites` and `POST /_dashboard/connect`.
 *
 * This is the port of the sites half of Go's `server_test.go` — the toolbar, the
 * segmented control, the cache, the group and row markup, the push hint and
 * the setup CTA — re-expressed over the four-state `ConnectionResult` that
 * replaced Go's `site_profiles` hostname match, plus the assertions Go could not
 * make because it had no Connect action: that a failing login puts **no child
 * output** anywhere in the response, and that a malformed URL spawns nothing.
 *
 * Fully offline and socket-free. Pages come from `server.dispatch`; SSE handlers
 * run against a recording stream. Provider calls go to an injected registry
 * whose clients are local fakes and which counts its own invocations, so the
 * cache assertions are made against call counts rather than against timing, and
 * no provider endpoint is contacted, ever. The site CLI is an injected object;
 * nothing here spawns a process.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("last-updated text stays inline instead of inheriting hosting section grid layout", async () => {
  const css = await readFile(
    new URL("../src/web/static/app.css", import.meta.url),
    "utf8",
  );
  assert.match(css, /\.last-updated\s*\{[^}]*display:\s*inline;/);
  assert.doesNotMatch(css, /\.last-updated\s*,/);
  assert.match(css, /\.sites-status\s*\{[^}]*flex:\s*0 0 auto;/);
  assert.match(
    css,
    /\.sites-status \.last-updated\s*\{[^}]*white-space:\s*nowrap;/,
  );
});

import { defaultFileSecurity } from "../dist/config/file-security.js";
import { atomicWriteFile } from "../dist/config/atomic-write.js";
import { ProfileLockManager } from "../dist/config/lock.js";
import { platformPaths } from "../dist/config/paths.js";
import { ConfigStore } from "../dist/config/profiles.js";
import { SITE_CLI_INSTALL_HINT } from "../dist/connection-state.js";
import { CliError } from "../dist/errors.js";
import { createHostingClientFactory } from "../dist/hosting/factory.js";
import {
  createDashboardServer,
  createSitesService,
  renderSitesResult,
} from "../dist/web/index.js";

const TOKEN = "f".repeat(64);
const TOKEN_HEADER = "x-novamira-dashboard-token";
const NOW = 1_700_000_000_000;

const roots = [];
const servers = [];

test.after(async () => {
  for (const server of servers) await server.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* Inventory fixtures                                                         */
/* -------------------------------------------------------------------------- */

function env(id, overrides = {}) {
  return {
    id,
    name: id,
    displayName: `${id} display`,
    isBlocked: false,
    isPremium: false,
    primaryDomain: `${id}.example.com`,
    ...overrides,
  };
}

/** Kinsta: environment-push capable and Novamira-setup capable. */
const KINSTA_SITES = [
  {
    id: "s1",
    name: "s1",
    displayName: "Multi Site",
    status: "live",
    primaryDomain: "multi.example.com",
    environments: [env("env-a"), env("env-b", { isPremium: true })],
  },
  {
    id: "s2",
    name: "s2",
    displayName: "Single Site",
    status: "live",
    primaryDomain: "single.example.com",
    environments: [env("env-c")],
  },
  {
    id: "s3",
    name: "",
    displayName: "",
    status: "live",
    environments: [],
  },
];

/** Pantheon: neither environment-push nor Novamira setup. */
const PANTHEON_SITES = [
  {
    id: "p1",
    name: "p1",
    displayName: "Plain Multi",
    status: "live",
    primaryDomain: "plain.example.com",
    environments: [env("env-p1"), env("env-p2")],
  },
];

const CONFIG = {
  version: 1,
  hostingProfiles: {
    prod: {
      provider: "kinsta",
      credential: { type: "env", name: "KINSTA_API_KEY" },
    },
    plain: {
      provider: "pantheon",
      credential: { type: "env", name: "PANTHEON_MACHINE_TOKEN" },
    },
  },
  pushes: {},
};

const ENVIRONMENT = {
  KINSTA_API_KEY: "kinsta-fake",
  HOSTINGER_API_TOKEN: "hostinger-fake",
  PANTHEON_MACHINE_TOKEN: "pantheon-fake",
  CPANEL_API_TOKEN: "cpanel-fake-not-a-real-secret",
  WHM_API_TOKEN: "whm-fake-not-a-real-secret",
};

/** cPanel: a site is a domain and its single environment is `domain:<domain>`. */
const CPANEL_CONFIG = {
  version: 1,
  hostingProfiles: {
    cp: {
      provider: "cpanel",
      credential: { type: "env", name: "CPANEL_API_TOKEN" },
      apiBaseUrl: "https://cpanel.example.test:2083/",
      companyId: "wptest",
    },
  },
  pushes: {},
};

const CPANEL_SITES = [
  {
    id: "wp.example.test",
    name: "wp.example.test",
    displayName: "wp.example.test",
    status: "live",
    primaryDomain: "wp.example.test",
    environments: [
      env("domain:wp.example.test", {
        name: "wp.example.test",
        displayName: "wp.example.test",
        primaryDomain: "wp.example.test",
      }),
    ],
  },
];

/** WHM: a site is `<account>:<domain>`, which is also its single environment id. */
const WHM_CONFIG = {
  version: 1,
  hostingProfiles: {
    srv: {
      provider: "whm",
      credential: { type: "env", name: "WHM_API_TOKEN" },
      apiBaseUrl: "https://whm.example.test:2087/",
      companyId: "root",
    },
  },
  pushes: {},
};

const WHM_SITES = [
  {
    id: "wptest:wp.example.test",
    name: "wp.example.test",
    displayName: "wp.example.test (wptest)",
    status: "live",
    primaryDomain: "wp.example.test",
    environments: [
      env("wptest:wp.example.test", {
        name: "live",
        displayName: "wp.example.test",
        primaryDomain: "wp.example.test",
      }),
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* Fixture                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * A snapshot builder: every environment id in `states` gets that state, and
 * anything not listed is left out of the map (which the view reads as
 * `not_configured`).
 */
function snapshotFor(queries, states, cliAvailable = true, profiles = {}) {
  const byKey = new Map();
  for (const query of queries) {
    const envId = query.key.split("/").at(-1);
    const state = states[envId];
    if (state !== undefined)
      byKey.set(query.key, { state, profiles: profiles[envId] ?? [] });
  }
  return { byKey, checkedAt: NOW, cliAvailable };
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function serviceSite(label) {
  return {
    id: "shared",
    name: "shared",
    displayName: label,
    status: "live",
    primaryDomain: `${label.toLowerCase()}.example.com`,
    environments: [env("shared-env")],
  };
}

function emptyInventory(profileName = undefined) {
  return {
    connections: {
      byKey: new Map(),
      checkedAt: NOW,
      cliAvailable: true,
    },
    profiles: {
      profiles:
        profileName === undefined
          ? []
          : [
              {
                name: profileName,
                siteUrl: `https://${profileName}.example.com`,
                origin: `https://${profileName}.example.com`,
                state: "connected",
              },
            ],
      checkedAt: NOW,
      cliAvailable: true,
    },
  };
}

async function fixture(options = {}) {
  const home = await mkdtemp(join(tmpdir(), "novamira-hq-sites-"));
  roots.push(home);
  const environment = { NOVAMIRA_HQ_HOME: home, ...ENVIRONMENT };
  const paths = platformPaths(environment, process.platform, home);
  const security = defaultFileSecurity();
  await atomicWriteFile(
    paths.configFile,
    JSON.stringify(options.config ?? CONFIG),
    security,
  );
  const store = new ConfigStore(
    paths.configFile,
    new ProfileLockManager(paths.stateDir, security),
    security,
  );

  const listCalls = [];
  const client = (provider, sites) => ({
    provider,
    validate: async () => ({
      provider,
      status: "ok",
      companyId: null,
      credential: "env:X",
    }),
    listSites: async (listOptions) => {
      listCalls.push({ provider, options: listOptions });
      if (options.listError !== undefined && provider === "pantheon")
        throw options.listError;
      return sites;
    },
    getSite: async () => ({}),
    listEnvironments: async () => [],
    read: async () => [],
    action: async () => ({}),
    operationStatus: async () => ({}),
  });

  const hosting = createHostingClientFactory({
    store,
    registry: {
      hostinger: () => client("hostinger", options.hostingerSites ?? []),
      kinsta: () => client("kinsta", options.kinstaSites ?? KINSTA_SITES),
      pantheon: () =>
        client("pantheon", options.pantheonSites ?? PANTHEON_SITES),
      cpanel: () => client("cpanel", options.cpanelSites ?? CPANEL_SITES),
      whm: () => client("whm", options.whmSites ?? WHM_SITES),
    },
    env: environment,
  });

  const connectCalls = [];
  const renameCalls = [];
  const inventoryCalls = [];
  const listing = options.siteProfiles ?? {
    profiles: [],
    checkedAt: NOW,
    cliAvailable: options.cliAvailable ?? true,
  };
  const server = createDashboardServer({
    version: "0.1.0-test",
    paths,
    store,
    hosting,
    credentials: async () => {
      throw new Error("the sites suite must not build a credential store");
    },
    environment,
    fetch: async () => {
      throw new Error("the sites suite must not make an outbound request");
    },
    now: options.now ?? (() => NOW),
    randomToken: () => TOKEN,
    integration: {
      connectionStates: async (queries) =>
        snapshotFor(
          queries,
          options.states ?? {},
          options.cliAvailable ?? true,
          options.profiles ?? {},
        ),
      siteInventory: async (queries) => {
        inventoryCalls.push(queries);
        return {
          connections: snapshotFor(
            queries,
            options.states ?? {},
            options.cliAvailable ?? true,
            options.profiles ?? {},
          ),
          profiles: listing,
        };
      },
      listProfiles: async () => listing,
      connect: async (siteUrl, name) => {
        connectCalls.push(name === undefined ? siteUrl : `${siteUrl} ${name}`);
        return options.connect ?? { kind: "connected" };
      },
      logoutProfile: options.logoutProfile ?? (async () => ({ kind: "done" })),
      renameProfile: async (name, newName) => {
        renameCalls.push([name, newName]);
        return options.rename ?? { kind: "done" };
      },
      removeProfile: async () => ({ kind: "done" }),
    },
    doctor: async () => {
      throw new Error("the sites suite runs no doctor report");
    },
    updates: {
      check: async () => {
        throw new Error("the sites suite must not reach a package registry");
      },
      install: async () => {
        throw new Error("the sites suite must not run a package manager");
      },
    },
  });
  servers.push(server);
  return {
    server,
    store,
    listCalls,
    connectCalls,
    renameCalls,
    inventoryCalls,
  };
}

function request(path, options = {}) {
  const target = new URL(path, "http://127.0.0.1:8787");
  return {
    method: options.method ?? "GET",
    path: decodeURIComponent(target.pathname),
    query: target.searchParams,
    headers: { host: "127.0.0.1:8787", ...options.headers },
    signal: new AbortController().signal,
    body: async () => options.body ?? "",
  };
}

function authorized(path, options = {}) {
  return request(path, {
    ...options,
    headers: { [TOKEN_HEADER]: TOKEN, ...options.headers },
  });
}

async function page(server, path) {
  const response = await server.dispatch(request(path));
  assert.equal(response.kind, "html", path);
  assert.equal(response.status, 200, path);
  return response.body.markup;
}

function fakeSseStream() {
  const elements = [];
  const signals = [];
  return {
    elements,
    signals,
    get body() {
      return [
        ...signals.map((value) => JSON.stringify(value)),
        ...elements.map((patch) => patch.markup),
      ].join("\n");
    },
    get order() {
      return elements.map((patch) => `${patch.selectorId}/${patch.mode}`);
    },
    find(selectorId) {
      return elements.find((patch) => patch.selectorId === selectorId);
    },
    stream: {
      patchElements(markup, target) {
        elements.push({
          selectorId: target.selectorId,
          mode: target.mode,
          markup: markup.markup,
        });
      },
      patchSignals(values) {
        signals.push(values);
      },
      close() {},
    },
  };
}

async function sse(server, incoming) {
  const response = await server.dispatch(incoming);
  if (response.kind !== "sse") return { response, recorder: undefined };
  const recorder = fakeSseStream();
  await response.run(recorder.stream);
  return { response, recorder };
}

/** The one route this suite drives for inventory. */
function sitesRequest(query = "include_envs=true") {
  return authorized(`/_dashboard/sites?${query}`);
}

/* -------------------------------------------------------------------------- */
/* 1-3: the static page                                                       */
/* -------------------------------------------------------------------------- */

test("1: the toolbar refreshes in background on mount and offers one Refresh action", async () => {
  const { server } = await fixture();
  const markup = await page(server, "/sites");
  for (const want of [
    'data-indicator="sites.loading"',
    "/_dashboard/sites?include_envs=true",
    // The `&` is hardened to `&` inside the JS string literal, so an
    // already-escaped attribute value cannot be re-interpreted after the HTML
    // parser un-escapes it.
    "include_envs=true\\u0026refresh=true",
    "data-on:change=",
    "data-on:submit__prevent=",
    ">Refresh</button>",
    "Last updated: never",
    'class="spinner"',
    '<option value="__all__">All hosting accounts</option>',
    '<option value="__manual__">Manually added sites</option>',
    ">prod (Kinsta)<",
  ])
    assert.ok(markup.includes(want), want);
  assert.ok(markup.includes("data-init="));
  assert.ok(!markup.includes("Update hosting inventory"));
  assert.ok(!markup.includes(">Check connections</button>"));
  // Go's controls that HQ deletes: the site form, the manual load button and
  // the environments checkbox (the toolbar always asks for environments).
  for (const gone of [
    "Load Sites",
    "Include environments",
    "Add a site",
    "site-name",
    "siteForm",
  ])
    assert.ok(!markup.includes(gone), gone);
  assert.ok(!/application[-_ ]?password/i.test(markup));
});

test("2: status dropdown uses factual categories without counters", async () => {
  const { server } = await fixture();
  const markup = await page(server, "/sites");
  for (const want of [
    'class="sites-status-filter"',
    'value="all"',
    'value="saved"',
    'value="missing"',
    'value="attention"',
  ])
    assert.ok(markup.includes(want), want);
  assert.ok(!markup.includes("data-sf-count"));
  assert.ok(!markup.includes('class="seg-btn'));
});

test("3: the search box is the selector sites-filter.js delegates on", async () => {
  const { server } = await fixture();
  const markup = await page(server, "/sites");
  assert.ok(markup.includes('data-bind="sites.search"'));
  assert.ok(markup.includes('<div id="sites-result" class="results empty">'));
  assert.ok(markup.includes('<div id="sites-status" class="sites-status">'));
  assert.ok(!markup.includes('class="sites-filter-bar"'));
  assert.ok(markup.includes("<span>Connection</span>"));
  assert.ok(markup.includes('<option value="all">All states</option>'));
  const toolbar = markup.match(
    /<form class="toolbar sites-toolbar"[\s\S]*?<\/form>/,
  )?.[0];
  assert.ok(toolbar?.includes('class="sites-status-filter"'));
  assert.ok(toolbar?.includes('class="show-hidden-sites"'));
  assert.ok(toolbar?.includes('<label class="search"><span>Search</span>'));
  assert.match(
    toolbar,
    /class="sites-toolbar-meta">[\s\S]*id="sites-status"[\s\S]*class="show-hidden-sites"/,
  );
  assert.ok(
    markup.includes(
      'class="hosting-hidden-toggle" title="Visibility preferences are saved in this browser"',
    ),
  );
  assert.ok(!markup.includes("(saved in this browser)"));
});

/* -------------------------------------------------------------------------- */
/* 4-5: the route and its cache                                               */
/* -------------------------------------------------------------------------- */

test("4: the route patches status inner, result outer and toast outer, in that order", async () => {
  const { server } = await fixture();
  const { recorder } = await sse(server, sitesRequest());
  assert.deepEqual(recorder.order, [
    "sites-status/inner",
    "sites-result/outer",
    "toast/outer",
  ]);
  const result = recorder.find("sites-result").markup;
  assert.ok(result.startsWith('<div id="sites-result" class="results">'));
  // The inner fragment must not carry a wrapper of its own.
  const status = recorder.find("sites-status").markup;
  assert.ok(!status.includes('id="sites-status"'));
  assert.ok(status.includes(`data-checked-at="${String(NOW)}"`));
  assert.ok(status.includes("Last updated: "));
  // Never the page.
  assert.equal(recorder.find("main"), undefined);
  assert.equal(recorder.find("nav"), undefined);
});

test("5: a second call inside the TTL makes no provider request; refresh does", async () => {
  const { server, listCalls } = await fixture();
  await sse(server, sitesRequest());
  const first = listCalls.length;
  assert.equal(first, 2, "one listSites per hosting profile");
  assert.deepEqual(listCalls[0].options, { includeEnvironments: true });

  await sse(server, sitesRequest());
  assert.equal(listCalls.length, first, "the warm cache answered");

  await sse(server, sitesRequest("include_envs=true&refresh=true"));
  assert.equal(listCalls.length, first * 2, "refresh re-listed every profile");

  // A different cache key is a different entry, not a hit.
  await sse(server, sitesRequest("include_envs=false"));
  assert.equal(listCalls.length, first * 2 + 2);
});

test("5b: a provider mutation invalidates the cache, as Go's clearSitesCacheLocked did", async () => {
  const { server, listCalls } = await fixture();
  await sse(server, sitesRequest());
  const before = listCalls.length;
  await sse(
    server,
    authorized("/_dashboard/providers/remove?profile=plain", {
      method: "POST",
      body: JSON.stringify({ token: TOKEN }),
    }),
  );
  await sse(server, sitesRequest());
  assert.ok(listCalls.length > before, "the cache was dropped");
});

test("5c: a failing provider is a group error, and the others still render", async () => {
  const { server } = await fixture({
    listError: new CliError("network_error", "Pantheon said no.", {
      details: { host: "api.pantheon.invalid" },
    }),
  });
  const { recorder } = await sse(server, sitesRequest());
  const result = recorder.find("sites-result").markup;
  assert.ok(result.includes('<span class="pill danger">error</span>'));
  assert.ok(result.includes("Pantheon said no."));
  assert.ok(result.includes("Multi Site"), "the healthy group still rendered");
  // A group failure is not a page failure: the toast stays quiet.
  assert.ok(!recorder.find("toast").markup.includes("show"));
  // The message reaches the page; `details` never does, because a notice
  // bypasses `failureEnvelope`'s redaction entirely.
  assert.ok(!recorder.body.includes("api.pantheon.invalid"));
});

test("5c-2: one offline provider keeps its last sites while healthy providers refresh", async () => {
  let now = NOW;
  let round = 1;
  const inventoryQueries = [];
  const service = createSitesService({
    store: {
      listHostingProfiles: async () => [
        { name: "prod", profile: CONFIG.hostingProfiles.prod },
        { name: "plain", profile: CONFIG.hostingProfiles.plain },
      ],
    },
    hosting: {
      clientFromEntry: async (entry) => ({
        listSites: async () => {
          if (entry.name === "plain" && round === 2) {
            throw new CliError("network_error", "Pantheon API unavailable.");
          }
          return [serviceSite(`${entry.name}-${round}`)];
        },
      }),
    },
    integration: {
      siteInventory: async (queries) => {
        inventoryQueries.push(queries);
        return emptyInventory();
      },
    },
    now: () => now,
  });

  const first = await service.list({
    profile: "__all__",
    includeEnvs: true,
    refresh: true,
  });
  assert.equal(first.storedAt, NOW);

  now += 60_000;
  round = 2;
  const refreshed = await service.list({
    profile: "__all__",
    includeEnvs: true,
    refresh: true,
  });
  const healthy = refreshed.groups.find((group) => group.profile === "prod");
  const offline = refreshed.groups.find((group) => group.profile === "plain");

  assert.equal(healthy.sites[0].displayName, "prod-2");
  assert.equal(healthy.error, undefined);
  assert.equal(offline.sites[0].displayName, "plain-1");
  assert.equal(offline.stale, true);
  assert.equal(offline.error, "Pantheon API unavailable.");
  assert.equal(
    refreshed.storedAt,
    NOW,
    "the page timestamp does not claim the retained provider data is fresh",
  );
  assert.ok(
    inventoryQueries
      .at(-1)
      .some((query) => query.key === "plain/shared/shared-env"),
    "CLI connection checks still include the retained environment",
  );
  assert.equal(service.snapshot("__all__", true), refreshed);

  const markup = renderSitesResult({
    ...refreshed,
    notice: { level: "neutral", message: "" },
  }).markup;
  assert.ok(markup.includes("plain-1"));
  assert.ok(markup.includes("API unavailable"));
  assert.ok(markup.includes("does not mean the sites are offline"));
  assert.ok(markup.includes("prod-2"));
});

test("cached snapshots survive TTL without provider calls and connection checks are separate", async () => {
  let calls = 0;
  let checks = 0;
  let now = NOW;
  const service = createSitesService({
    store: {
      listHostingProfiles: async () => [
        { name: "prod", profile: CONFIG.hostingProfiles.prod },
      ],
    },
    hosting: {
      clientFromEntry: async () => ({
        listSites: async () => {
          calls++;
          return [serviceSite("Saved")];
        },
      }),
    },
    integration: {
      siteInventory: async () => {
        checks++;
        return emptyInventory();
      },
    },
    now: () => now,
  });
  assert.equal(service.snapshot("__all__", true), undefined);
  await service.verifyConnections("__all__", true);
  assert.equal(calls, 0);
  await service.list({ profile: "__all__", includeEnvs: true, refresh: true });
  now += 600000;
  const before = checks;
  assert.equal(
    service.snapshot("__all__", true).groups[0].sites[0].displayName,
    "Saved",
  );
  assert.equal(checks, before);
  await service.verifyConnections("__all__", true);
  assert.equal(calls, 1);
  assert.equal(checks, before + 1);
  service.invalidate();
  assert.equal(service.snapshot("__all__", true), undefined);
});

test("5d: invalidation supersedes an older in-flight provider load", async () => {
  const oldLoad = deferred();
  const newLoad = deferred();
  let calls = 0;
  const service = createSitesService({
    store: {
      listHostingProfiles: async () => [
        { name: "prod", profile: CONFIG.hostingProfiles.prod },
      ],
    },
    hosting: {
      clientFromEntry: async () => ({
        listSites: async () => {
          calls += 1;
          return calls === 1 ? oldLoad.promise : newLoad.promise;
        },
      }),
    },
    integration: { siteInventory: async () => emptyInventory() },
    now: () => NOW,
  });
  const request = {
    profile: "__all__",
    includeEnvs: true,
    refresh: false,
  };

  const oldResult = service.list(request);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);
  service.invalidate();
  const newResult = service.list(request);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    calls,
    2,
    "post-invalidation work does not join the old promise",
  );

  newLoad.resolve([serviceSite("New")]);
  assert.equal((await newResult).groups[0].sites[0].displayName, "New");
  oldLoad.resolve([serviceSite("Old")]);
  assert.equal(
    (await oldResult).groups[0].sites[0].displayName,
    "New",
    "the obsolete request retries against the current generation",
  );
  assert.equal(
    (await service.list(request)).groups[0].sites[0].displayName,
    "New",
  );
  assert.equal(calls, 2, "the obsolete load did not repopulate the cache");
});

test("5e: invalidation discards a delayed warm CLI-profile refresh", async () => {
  const delayedInventory = deferred();
  let inventoryCalls = 0;
  const service = createSitesService({
    store: {
      listHostingProfiles: async () => [
        { name: "prod", profile: CONFIG.hostingProfiles.prod },
      ],
    },
    hosting: {
      clientFromEntry: async () => ({
        listSites: async () => [serviceSite("Current")],
      }),
    },
    integration: {
      siteInventory: async () => {
        inventoryCalls += 1;
        return inventoryCalls === 1
          ? emptyInventory()
          : delayedInventory.promise;
      },
    },
    now: () => NOW,
  });
  const request = {
    profile: "__all__",
    includeEnvs: true,
    refresh: false,
  };
  await service.list(request);

  const refresh = service.refreshWarm("__all__", true);
  await Promise.resolve();
  assert.equal(inventoryCalls, 2);
  service.invalidate();
  delayedInventory.resolve(emptyInventory("obsolete-profile"));
  assert.equal(await refresh, undefined);
  assert.equal(service.warm("__all__", true), undefined);
});

/* -------------------------------------------------------------------------- */
/* 6-10: the result markup                                                    */
/* -------------------------------------------------------------------------- */

async function resultMarkup(options = {}) {
  const { server, ...rest } = await fixture(options);
  const { recorder } = await sse(server, sitesRequest());
  return { markup: recorder.find("sites-result").markup, server, ...rest };
}

test("6: a multi-environment site is a <details>, a single one a plain row", async () => {
  const { markup } = await resultMarkup();
  assert.ok(markup.includes('<details class="site-row site-row-multi"'));
  assert.ok(markup.includes('<span class="pill">2 environments</span>'));
  assert.equal(markup.split('class="env-subrow"').length - 1, 4);
  assert.ok(!markup.includes('<span class="env-tag">Premium</span>'));
  assert.ok(
    markup.includes(
      '>Environment details</summary><p class="field-help">Hosting tier: Premium</p></details>',
    ),
  );
  assert.ok(markup.includes(">env-a display<"));
  // The single-environment site is a div with no summary of its own.
  assert.match(markup, /<div class="site-row"[^>]+data-hosting-site-key=/);
  assert.ok(markup.includes(">Single Site<"));
  // The zero-environment site falls back to its id for a title.
  assert.ok(markup.includes(">s3<"));
  assert.ok(markup.includes('<span class="ui-item-count">3 sites</span>'));
});

test("7: every .site-row carries data-nm-state, and only the two frozen values", async () => {
  const connected = await resultMarkup({
    states: {
      "env-a": "connected",
      "env-b": "connected",
      "env-c": "connected",
      "env-p1": "connected",
      "env-p2": "connected",
    },
  });
  const values = [...connected.markup.matchAll(/data-nm-state="([^"]*)"/g)].map(
    (match) => match[1],
  );
  assert.equal(values.length, 4, "one per site row");
  for (const value of values)
    assert.ok(["installed", "install"].includes(value), value);
  // s1, s2 and p1 are fully connected; s3 has no environment at all.
  assert.deepEqual(values.filter((value) => value === "installed").length, 3);
  assert.deepEqual(values.filter((value) => value === "install").length, 1);

  // One environment short of connected demotes the whole row.
  const partial = await resultMarkup({
    states: { "env-a": "connected", "env-c": "connected" },
  });
  const partialValues = [
    ...partial.markup.matchAll(/data-nm-state="([^"]*)"/g),
  ].map((match) => match[1]);
  assert.deepEqual(partialValues.filter((v) => v === "installed").length, 1);
});

test("saved but unavailable connections are not classified as needing attention", async () => {
  const { markup } = await resultMarkup({
    states: { "env-a": "unavailable", "env-b": "unavailable" },
    profiles: { "env-a": ["saved-profile"] },
  });
  assert.ok(markup.includes('data-connection-filter="saved unknown"'));
  assert.ok(!markup.includes('data-connection-filter="attention"'));
});

test("8: the four connection states render their documented pill and actions", async () => {
  const { markup } = await resultMarkup({
    states: {
      "env-a": "connected",
      "env-b": "reconnect_required",
      "env-c": "not_configured",
      "env-p1": "unavailable",
    },
  });
  assert.ok(markup.includes('data-connection-filter="saved attention"'));
  assert.ok(markup.includes('data-connection-filter="missing"'));
  assert.ok(markup.includes('data-connection-filter="unknown"'));
  assert.ok(
    markup.includes('<span class="connection-status">Connected</span>'),
  );
  assert.ok(
    markup.includes(
      '<span class="connection-status">Access renewal required</span>',
    ),
  );
  assert.ok(!markup.includes('<span class="pill">Not connected</span>'));
  assert.ok(markup.includes(">Connect</span>"));
  assert.ok(markup.includes(">Connection not verified</span>"));
  assert.ok(
    markup.includes(
      "novamira-hq site-cli auth login https://env-c.example.com",
    ),
  );
  assert.ok(markup.includes("/_dashboard/connect?url="));
  // `connected` offers nothing; the Setup CTA belongs to the two unconnected
  // states only.
  assert.ok(
    !markup.includes(
      "novamira-hq site-cli auth login https://env-a.example.com",
    ),
  );

  // With the site CLI absent every cell is Unknown, every Connect is disabled,
  // and the install hint is the only sentence on the page.
  const absent = await resultMarkup({
    cliAvailable: false,
    states: { "env-a": "connected" },
  });
  assert.ok(!absent.markup.includes('class="connection-status">Connected'));
  assert.equal(
    absent.markup.split(">Connection not verified</span>").length - 1,
    5,
    "one per environment",
  );
  assert.ok(absent.markup.includes(SITE_CLI_INSTALL_HINT));
  assert.equal(absent.markup.split(">Check connection</span>").length - 1, 5);
});

test("9: Push from here appears on each environment of a push-capable multi-env site", async () => {
  const { markup } = await resultMarkup();
  const hints = [
    ...markup.matchAll(/class="profile-menu-action" href="([^"]*)"/g),
  ]
    .map((match) => match[1])
    .filter((href) => href.startsWith("/push/new?"));
  assert.equal(hints.length, 2, "kinsta's two eligible environments only");
  for (const href of hints) {
    assert.ok(href.includes("profile=prod"));
    assert.ok(href.includes("site=s1"));
    assert.ok(href.includes("source=env-"));
    assert.ok(href.startsWith("/push/new?"));
  }
  assert.equal(markup.split(">Configure push…</a>").length - 1, 2);
});

test("10: supported hosting rows have one connect action with inspection context", async () => {
  const { markup } = await resultMarkup();
  const links = [
    ...markup.matchAll(/class="button link setup-cta" href="([^"]*)"/g),
  ].map((match) => match[1]);
  assert.equal(links.length, 0);
  assert.equal((markup.match(/>Connect<\/(?:button|span)>/g) ?? []).length, 5);
  assert.ok(!markup.includes('data-indicator="cliSites.loading"'));
  const indicators = [
    ...markup.matchAll(/data-indicator="(connecting_[^"]+)"/g),
  ].map((match) => match[1]);
  assert.ok(indicators.length > 1);
  assert.equal(new Set(indicators).size, indicators.length);
  assert.match(markup, /Connecting…/);
  assert.equal(markup.split("hosting_profile=prod").length - 1, 3);
  assert.ok(!markup.includes("hosting_profile=plain"));
  assert.ok(!markup.includes("Install / check Novamira"));
  assert.ok(!markup.includes("Fix set up"));
  assert.ok(!markup.includes("connected-directly"));
});

test("a cPanel site offers Connect with its hosting target for Setup, Create backup, and no Restore", async () => {
  const { markup, listCalls } = await resultMarkup({
    config: CPANEL_CONFIG,
    states: { "domain:wp.example.test": "not_configured" },
  });
  assert.deepEqual(
    listCalls.map(({ provider }) => provider),
    ["cpanel"],
  );
  // Setup is reached through Connect: the hosting profile and the cPanel
  // environment id travel with it, exactly as for the other setup providers.
  const connect =
    /<button[^>]*title="Check Novamira, then authorize[^>]*>/.exec(markup);
  assert.ok(connect, "the Connect button");
  const target = decodeURIComponent(connect[0]);
  assert.ok(target.includes("hosting_profile=cp"), target);
  assert.ok(target.includes("env=domain:wp.example.test"), target);
  assert.ok(target.includes("url=https://wp.example.test"), target);
  assert.doesNotMatch(connect[0], / disabled[ >]/);

  const actions = [
    ...markup.matchAll(/class="profile-menu-action" href="([^"]*)"/g),
  ].map((match) => match[1]);
  const backup = actions.find((href) => href.startsWith("/backup-create?"));
  assert.ok(backup, "Create backup is in the site menu");
  assert.ok(backup.includes("profile=cp"));
  assert.ok(backup.includes("site=wp.example.test"));
  assert.ok(backup.includes("env=domain%3Awp.example.test"));
  assert.equal(markup.split(">Create backup…</a>").length - 1, 1);
  assert.ok(actions.some((href) => href.startsWith("/hosting-tools?")));
  // cPanel's user API cannot restore a backup.
  assert.ok(!markup.includes(">Restore backup…</a>"));
  assert.ok(!actions.some((href) => href.startsWith("/backup-restore")));
});

test("a WHM site offers Connect with its hosting target for Setup, Create backup, and no Restore", async () => {
  const { markup, listCalls } = await resultMarkup({
    config: WHM_CONFIG,
    states: { "wptest:wp.example.test": "not_configured" },
  });
  assert.deepEqual(
    listCalls.map(({ provider }) => provider),
    ["whm"],
  );
  // Setup is reached through Connect with the WHM environment id.
  const connect =
    /<button[^>]*title="Check Novamira, then authorize[^>]*>/.exec(markup);
  assert.ok(connect, "the Connect button");
  const target = decodeURIComponent(connect[0]);
  assert.ok(target.includes("hosting_profile=srv"), target);
  assert.ok(target.includes("env=wptest:wp.example.test"), target);
  assert.doesNotMatch(connect[0], / disabled[ >]/);
  const actions = [
    ...markup.matchAll(/class="profile-menu-action" href="([^"]*)"/g),
  ].map((match) => match[1]);
  const backup = actions.find((href) => href.startsWith("/backup-create?"));
  assert.ok(backup, "Create backup is in the site menu");
  assert.ok(backup.includes("profile=srv"));
  assert.ok(backup.includes("env=wptest%3Awp.example.test"));
  assert.equal(markup.split(">Create backup…</a>").length - 1, 1);
  assert.ok(actions.some((href) => href.startsWith("/hosting-tools?")));
  // WHM, like cPanel, has no restore API.
  assert.ok(!markup.includes(">Restore backup…</a>"));
  assert.ok(!actions.some((href) => href.startsWith("/backup-restore")));
});

/* -------------------------------------------------------------------------- */
/* 11-13: connect                                                             */
/* -------------------------------------------------------------------------- */

function connectRequest(query) {
  return authorized(`/_dashboard/connect?${query}`, {
    method: "POST",
    body: JSON.stringify({ token: TOKEN }),
  });
}

test("11: a successful connect repaints the sites fragments and calls no provider", async () => {
  const { server, listCalls, connectCalls } = await fixture({
    states: { "env-a": "connected" },
  });
  await sse(server, sitesRequest());
  const before = listCalls.length;

  const { recorder } = await sse(
    server,
    connectRequest(
      "url=https%3A%2F%2Fenv-a.example.com&profile=__all__&include_envs=true",
    ),
  );
  assert.deepEqual(connectCalls, ["https://env-a.example.com"]);
  assert.equal(listCalls.length, before, "the warm cache answered");
  assert.deepEqual(recorder.order, [
    "sites-status/inner",
    "sites-result/outer",
    "toast/outer",
  ]);
  assert.ok(
    recorder
      .find("toast")
      .markup.includes("Authorization completed. https://env-a.example.com"),
  );
  assert.ok(
    !recorder
      .find("sites-result")
      .markup.includes("Authorization completed. https://env-a.example.com"),
  );
});

test("12: a failing connect patches only the toast, with a fixed hint and no child output", async () => {
  const { server, connectCalls } = await fixture({
    connect: { kind: "failed", reason: "cli_absent" },
  });
  const { recorder } = await sse(
    server,
    connectRequest("url=https%3A%2F%2Fenv-a.example.com&profile=__all__"),
  );
  assert.deepEqual(connectCalls, ["https://env-a.example.com"]);
  assert.deepEqual(recorder.order, ["toast/outer"]);
  const toast = recorder.find("toast").markup;
  assert.ok(toast.includes("danger"));
  assert.ok(toast.includes(SITE_CLI_INSTALL_HINT));
  // The outcome union has nowhere to put child text, so none can appear.
  for (const leak of ["stderr", "exit", "ENOENT", "spawn"])
    assert.ok(!recorder.body.includes(leak), leak);
});

test("12b: an unreachable local HTTPS site is told about its certificate, and no other site is", async () => {
  const { unavailableHint } = await import("../dist/connection-state.js");
  const { siteProfileRowView } = await import("../dist/web/views/types.js");
  const generic = unavailableHint("site_unreachable");
  for (const siteUrl of [
    "https://mysite.local",
    "https://shop.mysite.test/wordpress",
    "https://site.localhost:8443",
  ]) {
    const hint = unavailableHint("site_unreachable", { siteUrl });
    assert.match(hint, /certificate/, siteUrl);
    assert.match(hint, /\.localhost/, siteUrl);
    assert.notEqual(hint, generic, siteUrl);
  }
  for (const siteUrl of [
    "https://example.com",
    "http://mysite.local",
    "https://mysite.local.example.com",
    "not a url",
    "",
  ])
    assert.equal(
      unavailableHint("site_unreachable", { siteUrl }),
      generic,
      siteUrl,
    );
  // Only this reason has anything to say about a certificate.
  assert.doesNotMatch(
    unavailableHint("cli_timeout", { siteUrl: "https://mysite.local" }),
    /certificate/,
  );

  // The manual connection, where the operator first meets it.
  const { server } = await fixture({
    connect: { kind: "failed", reason: "site_unreachable" },
  });
  const { recorder } = await sse(
    server,
    connectRequest("url=https%3A%2F%2Fmysite.local&profile=__all__"),
  );
  assert.match(recorder.find("toast").markup, /certificate/);

  // And the row of a site that was connected before.
  for (const state of ["unreachable", "unknown"]) {
    const row = siteProfileRowView({
      name: "local",
      siteUrl: "https://mysite.local",
      state,
      ...(state === "unknown" ? { reason: "site_unreachable" } : {}),
    });
    assert.match(row.hint, /certificate/, state);
  }
  assert.equal(
    siteProfileRowView({
      name: "live",
      siteUrl: "https://example.com",
      state: "unreachable",
    }).hint,
    generic,
  );
});

test("13: a malformed or insecure ?url= spawns nothing", async () => {
  for (const raw of [
    "",
    "http%3A%2F%2Fexample.com",
    "https%3A%2F%2Fadmin%3Apw%40example.com",
    "https%3A%2F%2Fexample.com%2F%3Fa%3D1",
    "ftp%3A%2F%2Fexample.com",
  ]) {
    const { server, connectCalls } = await fixture();
    const { recorder } = await sse(server, connectRequest(`url=${raw}`));
    assert.deepEqual(connectCalls, [], raw);
    assert.deepEqual(recorder.order, ["toast/outer"], raw);
    assert.ok(recorder.find("toast").markup.includes("danger"), raw);
    // A rejected URL is never echoed with its userinfo.
    assert.ok(!recorder.body.includes("admin:pw"), raw);
  }
});

test("14: a connect whose cache entry has expired says so with the toast alone", async () => {
  const { server, listCalls } = await fixture();
  const { recorder } = await sse(
    server,
    connectRequest("url=https%3A%2F%2Fenv-a.example.com&profile=__all__"),
  );
  assert.deepEqual(recorder.order, ["toast/outer"]);
  assert.ok(recorder.find("toast").markup.includes("Authorization completed."));
  assert.equal(listCalls.length, 0, "connect never lists sites");
});

test("14b: connecting a hosting site that is already connected names the kept connection", async () => {
  const { server } = await fixture({
    connect: { kind: "connected", existingProfile: "manual-prod" },
  });
  const { recorder } = await sse(
    server,
    connectRequest("url=https%3A%2F%2Fenv-a.example.com&profile=__all__"),
  );
  const toast = recorder.find("toast").markup;
  assert.ok(toast.includes("already connected as manual-prod"));
  assert.ok(!toast.includes("Authorization completed."));
});

test("15: both routes refuse a missing or wrong token", async () => {
  const { server, connectCalls, listCalls } = await fixture();
  for (const [method, path] of [
    ["GET", "/_dashboard/sites?include_envs=true"],
    ["POST", "/_dashboard/connect?url=https%3A%2F%2Fexample.com"],
  ]) {
    for (const headers of [{}, { [TOKEN_HEADER]: "0".repeat(64) }]) {
      const response = await server.dispatch(
        request(path, { method, headers, body: "{}" }),
      );
      assert.equal(response.status, 403, `${path} ${JSON.stringify(headers)}`);
      assert.equal(response.envelope.error.code, "usage_error");
    }
  }
  assert.deepEqual(connectCalls, []);
  assert.equal(listCalls.length, 0);
});

test("16: matched CLI profiles stay in the hosting row and CLI-only sites are separate", async () => {
  const siteProfiles = {
    profiles: [
      {
        name: "prod",
        siteUrl: "https://env-a.example.com",
        origin: "https://env-a.example.com",
        state: "connected",
      },
      ...["staging", "staging-2"].map((name) => ({
        name,
        siteUrl: "https://env-c.example.com",
        origin: "https://env-c.example.com",
        state: "reconnect_required",
      })),
    ],
    checkedAt: NOW,
    cliAvailable: true,
  };
  const { server } = await fixture({
    states: { "env-a": "connected", "env-c": "reconnect_required" },
    profiles: { "env-a": ["prod"], "env-c": ["staging", "staging-2"] },
    siteProfiles,
  });
  const recorder = fakeSseStream();
  const response = await server.dispatch(
    authorized("/_dashboard/sites?include_envs=true"),
  );
  await response.run(recorder.stream);
  const markup = recorder.find("sites-result").markup;

  // `ConnectionResult.profiles` has carried these names since 6a and no view
  // rendered one until now: the cell said "Connected" without saying what was
  // connected, which left two site listings with no visible relation.
  assert.ok(
    !markup.includes('<span class="cli-profile-actions"><strong>prod</strong>'),
  );
  // Hosting owns the display; duplicate CLI profiles do not duplicate actions.
  assert.ok(!markup.includes("<strong>staging</strong>"));
  assert.ok(!markup.includes("name=staging-2"));
  assert.ok(
    markup.includes("/_dashboard/connect?url=https%3A%2F%2Fenv-c.example.com"),
  );
  assert.ok(markup.includes("name=staging"));
  assert.ok(markup.includes("hosting_profile=prod"));
  assert.ok(markup.includes("env=env-c"));
  assert.ok(markup.includes(">Disconnect</button>"));
  assert.ok(
    markup.includes(
      '<details class="profile-rename"><summary class="button tiny quiet profile-menu-action">Rename</summary>',
    ),
  );
  assert.ok(markup.includes(">Save name</button>"));
  assert.ok(markup.includes("novamira sites rename prod &lt;new-name&gt;"));
  assert.ok(
    !markup.includes(">Remove from list</button>"),
    "matched hosting profiles are not removable from inventory",
  );
  assert.ok(markup.includes(">Hide from list</button>"));

  // A cell with no match renders no link — `not_configured` has no profile by
  // definition, and inventing one would be worse than saying nothing.
  const { server: bare } = await fixture({ states: { "env-a": "connected" } });
  const cold = fakeSseStream();
  const plain = await bare.dispatch(
    authorized("/_dashboard/sites?include_envs=true"),
  );
  await plain.run(cold.stream);
  assert.ok(!cold.find("sites-result").markup.includes("/site-profiles"));
  assert.equal(
    (markup.match(/class="profile-menu"/g) ?? []).length,
    (cold.find("sites-result").markup.match(/class="profile-menu"/g) ?? [])
      .length,
    "matched profiles share the hosting menu instead of adding another ellipsis",
  );
});

test("an environment matches WordPress only by its own address, never its site's", async () => {
  // Kinsta and WP Engine report the first environment's domain as the site
  // domain, and Plesk reports the hosting container: matching either would
  // let one connected install lend its status and actions to another.
  const { server, inventoryCalls } = await fixture({
    kinstaSites: [
      {
        id: "k1",
        name: "k1",
        displayName: "Kinsta",
        status: "live",
        primaryDomain: "staging.example.com",
        environments: [
          env("staging", { primaryDomain: "staging.example.com" }),
          env("live", { primaryDomain: "https://www.example.com" }),
          env("bare", { primaryDomain: "  " }),
          env("unset", { primaryDomain: undefined }),
        ],
      },
    ],
  });
  const response = await server.dispatch(
    authorized("/_dashboard/sites?include_envs=true"),
  );
  await response.run(fakeSseStream().stream);
  const origins = Object.fromEntries(
    inventoryCalls
      .flat()
      .filter(({ key }) => key.startsWith("prod/k1/"))
      .map(({ key, origins }) => [key, origins]),
  );
  assert.deepEqual(origins, {
    "prod/k1/staging": ["staging.example.com"],
    "prod/k1/live": ["https://www.example.com"],
    // Without an address of its own, an environment falls back to the site's.
    "prod/k1/bare": ["staging.example.com"],
    "prod/k1/unset": ["staging.example.com"],
  });
});

test("hosting actions prefer an authorized duplicate and explicitly target its name", async () => {
  for (const names of [
    ["a-expired", "z-authorized"],
    ["z-authorized", "a-expired"],
  ]) {
    const { server } = await fixture({
      states: { "env-a": "connected" },
      profiles: { "env-a": names },
      siteProfiles: {
        profiles: names.map((name) => ({
          name,
          siteUrl: "https://env-a.example.com",
          origin: "https://env-a.example.com",
          state: name === "z-authorized" ? "connected" : "reconnect_required",
        })),
        checkedAt: NOW,
        cliAvailable: true,
      },
    });
    const recorder = fakeSseStream();
    const response = await server.dispatch(
      authorized("/_dashboard/sites?include_envs=true"),
    );
    await response.run(recorder.stream);
    const markup = recorder.find("sites-result").markup;
    assert.ok(!markup.includes("name=a-expired"));
    assert.ok(markup.includes("z-authorized"));
    assert.ok(!markup.includes("Manually added sites"));
  }
});

test("site source filter hides manual sites for hosting and excludes matched sites in manual-only mode", async () => {
  const { server } = await fixture({
    states: { "env-a": "connected" },
    profiles: { "env-a": ["matched"] },
    siteProfiles: {
      profiles: [
        {
          name: "matched",
          siteUrl: "https://env-a.example.com",
          origin: "https://env-a.example.com",
          state: "connected",
        },
        {
          name: "manual-only",
          siteUrl: "https://manual-only.example.com",
          origin: "https://manual-only.example.com",
          state: "connected",
        },
      ],
      checkedAt: NOW,
      cliAvailable: true,
    },
  });
  for (const profile of ["prod", "__manual__", "__all__"]) {
    const recorder = fakeSseStream();
    const response = await server.dispatch(
      authorized(`/_dashboard/sites?include_envs=true&profile=${profile}`),
    );
    await response.run(recorder.stream);
    const markup = recorder.find("sites-result").markup;
    assert.equal(
      markup.includes("manual-only.example.com"),
      profile !== "prod",
    );
    assert.equal(
      markup.includes("env-a.example.com"),
      profile !== "__manual__",
    );
    assert.equal(
      markup.includes("Hosting account ·"),
      profile !== "__manual__",
    );
  }
});

test("hide confirmation disconnect returns JSON only after success and requires the mutation token", async () => {
  const calls = [];
  const { server } = await fixture({
    logoutProfile: async (name) => {
      calls.push(name);
      return name === "failed"
        ? { kind: "failed", reason: "cli_timeout" }
        : { kind: "done" };
    },
  });
  const path = "/_dashboard/site-profiles/logout?response=json&name=chosen";
  assert.equal(
    (await server.dispatch(request(path, { method: "POST", body: "{}" })))
      .status,
    403,
  );
  assert.deepEqual(calls, []);
  const success = await server.dispatch(
    authorized(path, { method: "POST", body: "{}" }),
  );
  assert.equal(success.kind, "json");
  assert.deepEqual(success.envelope.data, { disconnected: true });
  assert.deepEqual(calls, ["chosen"]);
  const failed = await server.dispatch(
    authorized(path.replace("chosen", "failed"), {
      method: "POST",
      body: "{}",
    }),
  );
  assert.equal(failed.envelope.ok, false);
  const invalid = await server.dispatch(
    authorized(path.replace("chosen", "--bad"), { method: "POST", body: "{}" }),
  );
  assert.equal(invalid.envelope.ok, false);
  assert.deepEqual(calls, ["chosen", "failed"]);
});

test("18: the unified list renders unmatched CLI profiles as an inventory group", async () => {
  const siteProfiles = {
    profiles: [
      {
        name: "cli-prod",
        siteUrl: "https://env-a.example.com",
        origin: "https://env-a.example.com",
        state: "connected",
      },
      {
        name: "direct",
        siteUrl: "https://direct.example.com",
        origin: "https://direct.example.com",
        state: "reconnect_required",
      },
    ],
    checkedAt: NOW,
    cliAvailable: true,
  };
  const { markup } = await resultMarkup({
    states: { "env-a": "connected" },
    profiles: { "env-a": ["cli-prod"] },
    siteProfiles,
  });
  assert.ok(markup.includes('<section class="provider-sites cli-sites">'));
  assert.ok(
    markup.includes('class="inventory-group" open id="inventory-manual"'),
  );
  const groupIds = [
    ...markup.matchAll(/<details class="inventory-group" open id="([^"]+)"/g),
  ].map((match) => match[1]);
  assert.ok(groupIds.length > 1);
  assert.equal(new Set(groupIds).size, groupIds.length);
  assert.ok(
    !markup.includes('class="inventory-group" name='),
    "groups collapse independently, not as an exclusive accordion",
  );
  assert.ok(markup.includes("<h2>Manually added sites</h2>"));
  assert.ok(
    markup.indexOf("<h2>Manually added sites</h2>") <
      markup.indexOf("<p>Hosting account · "),
  );
  assert.ok(
    markup.includes(
      'class="inventory-group-heading"><h2>Manually added sites</h2>',
    ),
  );
  assert.ok(markup.includes("<p>Hosting account · "));
  assert.ok(!markup.includes('class="hosting-account-heading"'));
  assert.ok(markup.includes("Sites not linked to a hosting account."));
  assert.ok(markup.includes("direct.example.com"));
  assert.ok(
    markup.includes(
      'data-nm-state="install"><strong class="cli-site-name">direct</strong>',
    ),
  );
  assert.ok(!markup.includes("Reconnect required"));
  assert.ok(markup.includes("name=direct"));
  assert.equal(markup.split(">cli-prod<").length - 1, 0);
});

test("19: adding a CLI site sends the optional custom name", async () => {
  const { server, connectCalls } = await fixture();
  const { recorder } = await sse(
    server,
    authorized("/_dashboard/site-profiles/connect?unified=true", {
      method: "POST",
      body: JSON.stringify({
        cliSites: { url: "https://example.com", name: "my-site" },
        sites: { profile: "__all__", includeEnvs: true },
      }),
    }),
  );
  assert.deepEqual(connectCalls, ["https://example.com my-site"]);
  assert.deepEqual(recorder.order, [
    "toast/outer",
    "main/outer",
    "nav/outer",
    "toast/outer",
  ]);
  assert.deepEqual(recorder.signals, [
    { cliSites: { open: false, url: "", name: "", loading: false } },
  ]);
  const main = recorder.find("main").markup;
  assert.ok(main.includes("Site connected"));
  assert.ok(main.includes("my-site"));
  assert.ok(main.includes("https://example.com"));
  assert.ok(main.includes('href="/sites">Open Sites</a>'));
  assert.ok(main.includes('href="/sites?new=cli">Connect another site</a>'));
  assert.ok(!recorder.find("toast").markup.includes("Connected."));
});

test("adding a CLI site accepts a bare domain and connects over https", async () => {
  const { server, connectCalls } = await fixture();
  await sse(
    server,
    authorized("/_dashboard/site-profiles/connect?unified=true", {
      method: "POST",
      body: JSON.stringify({ cliSites: { url: "  shop.example.org  " } }),
    }),
  );
  assert.deepEqual(connectCalls, ["https://shop.example.org"]);
});

test("a completed CLI login shows success without refreshing every site status", async () => {
  const { server, connectCalls, inventoryCalls, listCalls } = await fixture();
  await sse(server, sitesRequest());
  const beforeInventory = inventoryCalls.length;
  const beforeProviders = listCalls.length;

  const { recorder } = await sse(
    server,
    authorized("/_dashboard/site-profiles/connect?unified=true", {
      method: "POST",
      body: JSON.stringify({ cliSites: { url: "https://example.com" } }),
    }),
  );
  assert.deepEqual(connectCalls, ["https://example.com"]);
  assert.ok(recorder.find("main").markup.includes("Site connected"));
  assert.equal(inventoryCalls.length, beforeInventory);
  assert.equal(listCalls.length, beforeProviders);

  await sse(server, sitesRequest());
  assert.equal(inventoryCalls.length, beforeInventory + 1);
  assert.equal(
    listCalls.length,
    beforeProviders,
    "the hosting cache stays warm",
  );
});

test("a CLI profile on a site without a compatible Novamira setup is explicit", async () => {
  const siteProfiles = {
    profiles: [
      {
        name: "not-ready",
        siteUrl: "https://direct.example.com",
        origin: "https://direct.example.com",
        state: "unknown",
        reason: "site_incompatible",
      },
    ],
    checkedAt: NOW,
    cliAvailable: true,
  };
  const { markup } = await resultMarkup({ siteProfiles });
  assert.ok(markup.includes("Connection not verified"));
  assert.ok(markup.includes("plugin may be missing"));
  assert.ok(markup.includes(">Check connection</span>"));
  assert.ok(!markup.includes(">Renew access</span>"));
  assert.ok(!markup.includes('class="status-action'));
  assert.ok(!markup.includes(">Unknown</span>"));
});

test("reconnecting a site that is already connected says so instead of adding it twice", async () => {
  const { renderSiteConnectSuccess } =
    await import("../dist/web/views/site-profiles.js");
  const reused = renderSiteConnectSuccess({
    siteUrl: "https://example.com",
    profileName: "prod",
    alreadyConnected: true,
  }).markup;
  assert.ok(reused.includes("Site already connected"));
  assert.ok(reused.includes("already connected as <strong>prod</strong>"));
  const fresh = renderSiteConnectSuccess({
    siteUrl: "https://example.com",
  }).markup;
  assert.ok(fresh.includes(">Site connected<"));
  assert.ok(!fresh.includes("already connected"));
});

test("the not-ready hint names Setup Novamira only where Setup is offered", async () => {
  const { unavailableHint } = await import("../dist/connection-state.js");
  const { connectionView } = await import("../dist/web/views/types.js");
  const result = {
    state: "unavailable",
    profiles: [],
    reason: "site_incompatible",
  };
  for (const hint of [
    unavailableHint("site_incompatible"),
    connectionView(result, true).hint,
    connectionView(result, true, false).hint,
  ]) {
    assert.ok(hint.includes("Is Novamira installed and active?"));
    assert.ok(!hint.includes("Setup"), hint);
  }
  for (const hint of [
    unavailableHint("site_incompatible", { setupAvailable: true }),
    connectionView(result, true, true).hint,
  ])
    assert.ok(hint.includes("Use Setup Novamira"), hint);
  assert.ok(
    unavailableHint("site_unreachable").includes(
      "Is Novamira installed and active?",
    ),
  );
});

test("20: renaming a CLI site posts the new name and uses only warm hosting inventory", async () => {
  const siteProfiles = {
    profiles: [
      {
        name: "prod",
        siteUrl: "https://env-a.example.com",
        origin: "https://env-a.example.com",
        state: "connected",
      },
    ],
    checkedAt: NOW,
    cliAvailable: true,
  };
  const { server, listCalls, renameCalls } = await fixture({
    states: { "env-a": "connected" },
    profiles: { "env-a": ["prod"] },
    siteProfiles,
  });
  await sse(server, sitesRequest());
  const before = listCalls.length;
  const renameSignal = "rename_" + Buffer.from("prod").toString("hex");

  const { recorder } = await sse(
    server,
    authorized(
      "/_dashboard/site-profiles/rename?name=prod&profile=__all__&include_envs=true&unified=true",
      {
        method: "POST",
        body: JSON.stringify({ [renameSignal]: " production " }),
      },
    ),
  );
  assert.deepEqual(renameCalls, [["prod", "production"]]);
  assert.equal(listCalls.length, before, "rename uses the warm provider cache");
  assert.deepEqual(recorder.order, [
    "sites-status/inner",
    "sites-result/outer",
    "toast/outer",
  ]);
  assert.ok(
    recorder.find("toast").markup.includes("Renamed prod to production."),
  );
});

test("21: invalid rename values spawn nothing", async () => {
  for (const newName of ["", "--json", "prod", "a b"]) {
    const { server, renameCalls } = await fixture();
    const renameSignal = "rename_" + Buffer.from("prod").toString("hex");
    const { recorder } = await sse(
      server,
      authorized("/_dashboard/site-profiles/rename?name=prod", {
        method: "POST",
        body: JSON.stringify({ [renameSignal]: newName }),
      }),
    );
    assert.deepEqual(renameCalls, [], newName);
    assert.deepEqual(recorder.order, ["toast/outer"], newName);
    assert.ok(recorder.find("toast").markup.includes("danger"), newName);
  }
});

test("Hostinger Agency Connect skips unsupported provisioning; classic setup stays available", async () => {
  const config = {
    version: 1,
    hostingProfiles: {
      host: {
        provider: "hostinger",
        credential: { type: "env", name: "HOSTINGER_API_TOKEN" },
      },
    },
    pushes: {},
  };
  const hostingerSites = ["agency:example", "classic.example.test"].map(
    (id) => ({
      id,
      name: id,
      displayName: id,
      status: "active",
      primaryDomain: "wp.example.test",
      environments: [env(id, { primaryDomain: "wp.example.test" })],
    }),
  );
  const { markup, server, connectCalls, listCalls } = await resultMarkup({
    config,
    hostingerSites,
  });
  const agencyButton = /<button[^>]*title="Hostinger Agency:[^>]*>/.exec(
    markup,
  )?.[0];
  assert.ok(
    agencyButton,
    "Agency connection explains the manual installation step",
  );
  const agencyTarget = decodeURIComponent(agencyButton);
  assert.match(agencyTarget, /url=https:\/\/wp.example.test/);
  assert.doesNotMatch(agencyTarget, /hosting_profile=|[?&]env=/);
  assert.match(markup, /hosting_profile=host/);
  assert.equal(markup.split("hosting_profile=host").length - 1, 1);

  // Dispatch the generated Agency action through the real dashboard handler.
  // The fixture refuses credential-store access or outbound setup requests.
  const action = /@post\(&quot;(.*?)&quot;/.exec(agencyButton)?.[1];
  assert.ok(action, "Agency Connect has a dashboard action");
  const target = JSON.parse('"' + action.replaceAll("&amp;", "&") + '"');
  const before = listCalls.length;
  const { recorder } = await sse(
    server,
    authorized(target, {
      method: "POST",
      body: JSON.stringify({ token: TOKEN }),
    }),
  );
  assert.deepEqual(connectCalls, ["https://wp.example.test"]);
  assert.equal(listCalls.length, before, "Connect uses the warm inventory");
  assert.match(recorder.find("toast").markup, /Authorization completed/);
});
