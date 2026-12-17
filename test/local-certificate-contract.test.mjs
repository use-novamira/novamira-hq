// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createLocalCertificateFetch,
  isLocalDevelopmentHost,
  isLoopbackAddress,
  localKeepsCertificate,
  localCertificatesDirectory,
} from "../dist/integration/local-certificate.js";

/* A certificate shaped like the one local development tools create for a site:
   self-signed, marked as a certificate authority, and served as the site's own
   certificate. Made here so no key is kept in the repository. */
const work = mkdtempSync(join(tmpdir(), "hq-local-cert-"));
const made = spawnSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-keyout",
    join(work, "key.pem"),
    "-out",
    join(work, "cert.pem"),
    "-subj",
    "/CN=mysite.local",
    "-addext",
    "subjectAltName=DNS:mysite.local",
    "-addext",
    "basicConstraints=CA:TRUE",
  ],
  { stdio: "ignore" },
);
const available = made.status === 0;
const skip = available ? false : "openssl is not available";
const key = available ? readFileSync(join(work, "key.pem")) : undefined;
const cert = available ? readFileSync(join(work, "cert.pem")) : undefined;
const der = available ? new X509Certificate(cert).raw : undefined;
rmSync(work, { recursive: true, force: true });

/** The refusal Deno gives for a certificate of that shape, trusted or not. */
const refusal = () =>
  new TypeError(
    "error sending request for url (https://mysite.local/): client error (Connect): invalid peer certificate: Other(OtherError(CaUsedAsEndEntity))",
  );

async function site(handler) {
  const requests = [];
  const server = https.createServer({ key, cert }, (request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const seen = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(seen);
      handler(seen, response);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    url: (path = "/") =>
      `https://mysite.local:${String(server.address().port)}${path}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

function harness(overrides = {}) {
  const calls = { fetch: 0, lookup: [], trusted: [] };
  const fetchLocal = createLocalCertificateFetch({
    platform: "darwin",
    fetch: async () => {
      calls.fetch += 1;
      throw refusal();
    },
    lookup: async (host) => {
      calls.lookup.push(host);
      return ["127.0.0.1"];
    },
    trusted: async (certificate, host) => {
      calls.trusted.push({ certificate, host });
      return true;
    },
    ...overrides,
  });
  return { fetchLocal, calls };
}

const ok = (_seen, response) => {
  response.writeHead(200, { "content-type": "application/json", "x-a": "1" });
  response.end('{"ok":true}');
};

test(
  "a local site's refused certificate is accepted when this Mac trusts exactly that certificate",
  {
    skip,
  },
  async () => {
    const server = await site(ok);
    try {
      const { fetchLocal, calls } = harness();
      const response = await fetchLocal(server.url("/wp-json/x?a=1"), {
        headers: { accept: "application/json", authorization: "Bearer t" },
        redirect: "manual",
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/json");
      assert.equal(response.headers.get("x-a"), "1");
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(
        calls.fetch,
        1,
        "the ordinary request is always tried first",
      );
      assert.deepEqual(calls.lookup, ["mysite.local"]);
      assert.equal(calls.trusted.length, 1);
      assert.equal(calls.trusted[0].host, "mysite.local");
      assert.deepEqual(Buffer.from(calls.trusted[0].certificate), der);
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].method, "GET");
      assert.equal(server.requests[0].url, "/wp-json/x?a=1");
      assert.equal(server.requests[0].headers.authorization, "Bearer t");
      assert.match(server.requests[0].headers.host, /^mysite\.local:\d+$/);
    } finally {
      await server.close();
    }
  },
);

test(
  "a certificate this Mac does not trust is refused as before, and nothing is sent",
  {
    skip,
  },
  async () => {
    const server = await site(ok);
    try {
      const { fetchLocal, calls } = harness({ trusted: async () => false });
      await assert.rejects(
        fetchLocal(server.url(), { headers: { authorization: "Bearer t" } }),
        /CaUsedAsEndEntity/,
      );
      assert.equal(calls.fetch, 1);
      assert.equal(server.requests.length, 0, "no request reached the site");
    } finally {
      await server.close();
    }
  },
);

test(
  "a name with several loopback addresses is reached on the one the site listens on",
  {
    skip,
  },
  async () => {
    // The site listens on IPv4 only, and the system lists IPv6 first.
    const server = await site(ok);
    try {
      const { fetchLocal, calls } = harness({
        lookup: async () => ["::1", "127.0.0.1"],
      });
      const response = await fetchLocal(server.url());
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(calls.trusted.length, 1);
      assert.equal(server.requests.length, 1);
    } finally {
      await server.close();
    }
  },
);

test("a check that cannot answer counts as not trusted", { skip }, async () => {
  const server = await site(ok);
  try {
    const { fetchLocal } = harness({
      trusted: async () => {
        throw new Error("no verdict");
      },
    });
    await assert.rejects(fetchLocal(server.url()), /CaUsedAsEndEntity/);
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test(
  "nothing but that refusal, on a Mac, for a local name on this computer, opens the other path",
  {
    skip,
  },
  async () => {
    const server = await site(ok);
    try {
      const port = new URL(server.url()).port;
      const cases = [
        ["another system", { platform: "linux" }, server.url()],
        ["another system", { platform: "win32" }, server.url()],
        ["a public name", {}, `https://example.com:${port}/`],
        ["plain HTTP", {}, `http://mysite.local:${port}/`],
        [
          "a local name on another machine",
          { lookup: async () => ["192.168.1.20"] },
          server.url(),
        ],
        [
          "a local name that is partly elsewhere",
          { lookup: async () => ["127.0.0.1", "10.0.0.5"] },
          server.url(),
        ],
        [
          "a name that does not resolve",
          { lookup: async () => [] },
          server.url(),
        ],
        [
          "a lookup that fails",
          {
            lookup: async () => {
              throw new Error("ENOTFOUND");
            },
          },
          server.url(),
        ],
      ];
      for (const [label, overrides, url] of cases) {
        const { fetchLocal, calls } = harness(overrides);
        await assert.rejects(fetchLocal(url), /CaUsedAsEndEntity/, label);
        assert.equal(calls.trusted.length, 0, label);
      }
      for (const message of [
        "invalid peer certificate: UnknownIssuer",
        "invalid peer certificate: Expired",
        "dns error: failed to lookup address information",
        "connection refused",
      ]) {
        const { fetchLocal, calls } = harness({
          fetch: async () => {
            throw new TypeError(message);
          },
        });
        await assert.rejects(fetchLocal(server.url()), (error) => {
          assert.equal(error.message, message);
          return true;
        });
        assert.equal(calls.lookup.length, 0, message);
      }
      assert.equal(server.requests.length, 0);
    } finally {
      await server.close();
    }
  },
);

test("a request the runtime accepts is returned untouched", async () => {
  const answer = new Response("fine");
  const { fetchLocal, calls } = harness({ fetch: async () => answer });
  assert.equal(await fetchLocal("https://mysite.local/"), answer);
  assert.equal(calls.lookup.length, 0);
  assert.equal(calls.trusted.length, 0);
});

test(
  "bodies, methods and redirects travel as the caller wrote them",
  {
    skip,
  },
  async () => {
    const server = await site((seen, response) => {
      if (seen.url === "/moved") {
        response.writeHead(302, { location: "/elsewhere" });
        response.end();
      } else if (seen.url === "/empty") {
        response.writeHead(204);
        response.end();
      } else {
        response.writeHead(201, { "set-cookie": ["a=1", "b=2"] });
        response.end(seen.body);
      }
    });
    try {
      const { fetchLocal } = harness();
      const posted = await fetchLocal(server.url("/token"), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&x=%C3%A8",
        redirect: "manual",
      });
      assert.equal(posted.status, 201);
      assert.equal(await posted.text(), "grant_type=refresh_token&x=%C3%A8");
      assert.deepEqual(posted.headers.getSetCookie(), ["a=1", "b=2"]);
      const sent = server.requests.at(-1);
      assert.equal(sent.method, "POST");
      assert.equal(sent.headers["content-length"], "33");
      assert.equal(
        sent.headers["content-type"],
        "application/x-www-form-urlencoded",
      );

      // The caller follows redirects itself, so a redirect is an answer.
      const moved = await fetchLocal(server.url("/moved"), {
        redirect: "manual",
      });
      assert.equal(moved.status, 302);
      assert.equal(moved.headers.get("location"), "/elsewhere");
      assert.equal(server.requests.length, 2, "the redirect was not followed");

      const empty = await fetchLocal(server.url("/empty"), {
        method: "DELETE",
      });
      assert.equal(empty.status, 204);
      assert.equal(await empty.text(), "");
    } finally {
      await server.close();
    }
  },
);

test(
  "once a site's certificate was accepted, later requests go straight to it and each is checked again",
  {
    skip,
  },
  async () => {
    const server = await site((seen, response) => {
      response.writeHead(200);
      response.end(seen.body);
    });
    try {
      const { fetchLocal, calls } = harness();
      await (await fetchLocal(server.url())).text();
      // A streamed body cannot be sent twice, so it must not be spent on a
      // request the runtime is known to refuse.
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("part one, "));
          controller.enqueue(new TextEncoder().encode("part two"));
          controller.close();
        },
      });
      const uploaded = await fetchLocal(server.url("/upload"), {
        method: "POST",
        body,
        duplex: "half",
      });
      assert.equal(await uploaded.text(), "part one, part two");
      assert.equal(calls.fetch, 1, "the runtime was asked once");
      assert.equal(calls.trusted.length, 1, "the verdict on one certificate");
      assert.equal(
        calls.lookup.length,
        2,
        "the address is resolved every time",
      );

      // The name stops pointing at this computer: the note about the origin is
      // dropped and the runtime answers for itself again.
      let elsewhere = false;
      const moving = harness({
        lookup: async () => (elsewhere ? ["192.168.1.20"] : ["127.0.0.1"]),
      });
      await (await moving.fetchLocal(server.url())).text();
      elsewhere = true;
      const before = server.requests.length;
      await assert.rejects(
        moving.fetchLocal(server.url()),
        /CaUsedAsEndEntity/,
      );
      assert.equal(moving.calls.fetch, 2);
      assert.equal(server.requests.length, before, "nothing was sent");
    } finally {
      await server.close();
    }
  },
);

test(
  "a streamed body is never retried after the runtime refused it",
  {
    skip,
  },
  async () => {
    const server = await site(ok);
    try {
      const { fetchLocal } = harness();
      await assert.rejects(
        fetchLocal(server.url("/upload"), {
          method: "POST",
          body: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
          duplex: "half",
        }),
        /CaUsedAsEndEntity/,
      );
      assert.equal(server.requests.length, 0);
    } finally {
      await server.close();
    }
  },
);

test(
  "the caller's cancellation stops a request on the other path",
  {
    skip,
  },
  async () => {
    let release;
    const server = await site((_seen, response) => {
      release = () => response.end("late");
    });
    try {
      const { fetchLocal } = harness();
      const controller = new AbortController();
      const pending = fetchLocal(server.url(), { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 100));
      controller.abort();
      await assert.rejects(pending, (error) => {
        assert.equal(error.name, "AbortError");
        return true;
      });
      release?.();

      const already = new AbortController();
      already.abort();
      await assert.rejects(
        fetchLocal(server.url(), { signal: already.signal }),
        (error) => {
          assert.equal(error.name, "AbortError");
          return true;
        },
      );
    } finally {
      await server.close();
    }
  },
);

test("local development names and loopback addresses are recognized narrowly", () => {
  for (const host of [
    "mysite.local",
    "shop.mysite.local",
    "site.test",
    "site.localhost",
    "localhost",
    "MySite.LOCAL",
  ])
    assert.equal(isLocalDevelopmentHost(host), true, host);
  for (const host of [
    "example.com",
    "local",
    "mysite.local.example.com",
    "mysite.locale",
    "test",
    "127.0.0.1",
    "192.168.1.10",
    "",
  ])
    assert.equal(isLocalDevelopmentHost(host), false, host);
  for (const address of ["127.0.0.1", "127.8.9.10", "::1"])
    assert.equal(isLoopbackAddress(address), true, address);
  for (const address of [
    "128.0.0.1",
    "10.0.0.1",
    "192.168.1.1",
    "0.0.0.0",
    "::",
    "fe80::1",
    "::ffff:10.0.0.1",
    "",
  ])
    assert.equal(isLoopbackAddress(address), false, address);
});

test(
  "a certificate is accepted only when it is the one Local keeps for that site",
  {
    skip,
  },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "hq-local-home-"));
    try {
      const directory = localCertificatesDirectory(home);
      assert.equal(
        directory,
        join(
          home,
          "Library",
          "Application Support",
          "Local",
          "run",
          "router",
          "nginx",
          "certs",
        ),
      );
      // Local is not installed, or has no site yet.
      assert.equal(
        await localKeepsCertificate(der, "mysite.local", directory),
        false,
      );

      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "notes.txt"), "not a certificate");
      writeFileSync(join(directory, "broken.crt"), "not a certificate either");
      writeFileSync(join(directory, "mysite.local.key"), "a key is never read");
      assert.equal(
        await localKeepsCertificate(der, "mysite.local", directory),
        false,
      );

      writeFileSync(join(directory, "mysite.local.crt"), cert);
      assert.equal(
        await localKeepsCertificate(der, "mysite.local", directory),
        true,
      );
      // The same bytes, for a name the certificate was not made for.
      assert.equal(
        await localKeepsCertificate(der, "other.local", directory),
        false,
      );

      // Another certificate, even one for the same name, is not the one kept.
      const other = Buffer.from(der);
      other[other.length - 1] ^= 0xff;
      assert.equal(
        await localKeepsCertificate(other, "mysite.local", directory),
        false,
      );
      assert.equal(
        await localKeepsCertificate(
          new Uint8Array(),
          "mysite.local",
          directory,
        ),
        false,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
