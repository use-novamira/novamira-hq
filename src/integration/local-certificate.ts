// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * HTTPS to a site created with Local, whose certificate the desktop runtime
 * refuses on its form alone.
 *
 * **The certificate.** Local gives each site one self-signed certificate that
 * is marked as a certificate authority and is also served as the site's own
 * certificate. The desktop site-CLI role runs on Deno, whose verifier refuses
 * a certificate authority used as a site certificate (`CaUsedAsEndEntity`)
 * whether or not it is trusted, and offers no setting for it. So a site on
 * the operator's own computer could not be connected over HTTPS at all.
 *
 * **What this does, and only this.** It wraps the runtime's `fetch`. The
 * ordinary request is always tried first, and its answer or its error is
 * returned untouched unless every one of these holds:
 *
 * - the system is macOS, the only one this was measured on;
 * - the request is HTTPS to a local development name (`*.local`, `*.test`,
 *   `*.localhost`, `localhost`);
 * - the runtime refused the certificate for exactly that reason;
 * - the name resolves to this computer and nowhere else.
 *
 * Then a connection is opened to that loopback address and the certificate
 * the site presents on it is read. Only if it is, byte for byte, the
 * certificate Local keeps for that site in its own folder is the request
 * written, and it is written on that same connection, so the certificate that
 * was compared is the one that is used. Anything else closes the connection
 * with nothing sent and rethrows the runtime's error.
 *
 * **What it is not.** It does not disable certificate verification, widen it
 * for any public name, read a private key, read or change the trust store, or
 * remember an answer beyond this process: every request is a new connection
 * and its certificate is read again.
 *
 * It imports Node builtins only and takes the runtime's `fetch`, the name
 * lookup and the certificate check as arguments, so the contract tests drive
 * it under Node against a real TLS server.
 */

import { createHash, X509Certificate } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readdir, readFile } from "node:fs/promises";
import http from "node:http";
import { isIP } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";
import { isLocalDevelopmentHost } from "../local-host.js";

export { isLocalDevelopmentHost };

type Fetch = typeof fetch;
type FetchInput = Parameters<Fetch>[0];
type FetchInit = (RequestInit & { duplex?: "half" }) | undefined;

export interface LocalCertificateOptions {
  /** The runtime's own `fetch`: always tried first. */
  readonly fetch: Fetch;
  readonly platform: NodeJS.Platform;
  /** Every address the name resolves to, as the system resolves it. */
  readonly lookup: (host: string) => Promise<readonly string[]>;
  /** Whether this exact certificate (DER) is the one expected for `host`. */
  readonly trusted: (certificate: Uint8Array, host: string) => Promise<boolean>;
}

export function isLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return address.startsWith("127.");
  if (family === 6) return address === "::1" || address === "0:0:0:0:0:0:0:1";
  return false;
}

/** The runtime's refusal of a certificate authority served as a site's own. */
function refusedAsAuthority(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current.message.includes("CaUsedAsEndEntity")) return true;
    current = current.cause;
  }
  return false;
}

function targetOf(input: FetchInput): URL | undefined {
  if (typeof input !== "string" && !(input instanceof URL)) return undefined;
  try {
    return new URL(input);
  } catch {
    return undefined;
  }
}

function abortError(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError");
}

/** Read afresh on every call: an abort can arrive across any `await`. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Statuses and methods whose response has no body to read. */
function hasNoBody(method: string, status: number): boolean {
  return (
    method === "HEAD" || status === 204 || status === 205 || status === 304
  );
}

export function createLocalCertificateFetch(
  options: LocalCertificateOptions,
): Fetch {
  /** Origins the runtime is known to refuse; a note to skip it, not a verdict. */
  const refused = new Set<string>();
  const verdicts = new Map<string, Promise<boolean>>();

  const trusts = (certificate: Uint8Array, host: string): Promise<boolean> => {
    const key = `${createHash("sha256").update(certificate).digest("hex")} ${host}`;
    let verdict = verdicts.get(key);
    if (verdict === undefined) {
      verdict = options.trusted(certificate, host).catch(() => false);
      verdicts.set(key, verdict);
    }
    return verdict;
  };

  /** A connection to this computer that presents the expected certificate. */
  const connect = async (
    target: URL,
    signal: AbortSignal | undefined,
  ): Promise<tls.TLSSocket | undefined> => {
    let addresses: readonly string[];
    try {
      addresses = await options.lookup(target.hostname);
    } catch {
      return undefined;
    }
    if (addresses.length === 0 || !addresses.every(isLoopbackAddress))
      return undefined;
    if (aborted(signal)) throw abortError(signal);

    const open = (address: string): Promise<tls.TLSSocket | undefined> =>
      new Promise<tls.TLSSocket | undefined>((resolve, reject) => {
        const opened = tls.connect({
          host: address,
          port: target.port === "" ? 443 : Number(target.port),
          servername: target.hostname,
          // The runtime's verifier has already answered. What decides here is
          // the verdict on the presented certificate, read before any byte of
          // the request is written.
          rejectUnauthorized: false,
          ALPNProtocols: ["http/1.1"],
        });
        const onAbort = (): void => {
          opened.destroy();
          reject(abortError(signal));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        opened.once("error", () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(undefined);
        });
        opened.once("secureConnect", () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(opened);
        });
      });
    // A name often has an IPv4 and an IPv6 loopback address while the local
    // server listens on one of them only.
    let socket: tls.TLSSocket | undefined;
    for (const address of addresses) {
      socket = await open(address);
      if (socket !== undefined) break;
    }
    if (socket === undefined) return undefined;
    // After the handshake a failure belongs to whoever is using the socket.
    socket.on("error", () => undefined);

    const certificate = socket.getPeerCertificate().raw as
      Uint8Array | undefined;
    if (
      certificate === undefined ||
      certificate.byteLength === 0 ||
      !(await trusts(certificate, target.hostname))
    ) {
      socket.destroy();
      return undefined;
    }
    if (aborted(signal)) {
      socket.destroy();
      throw abortError(signal);
    }
    return socket;
  };

  const send = async (
    socket: tls.TLSSocket,
    target: URL,
    init: FetchInit,
  ): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    const streamed = init?.body instanceof ReadableStream;
    // `Request` normalizes the method, the headers and every kind of body the
    // caller may have passed, exactly as the runtime's `fetch` would.
    const request = new Request(target, {
      method: init?.method ?? "GET",
      ...(init?.headers === undefined ? {} : { headers: init.headers }),
      ...(init?.body === undefined || init.body === null
        ? {}
        : { body: init.body }),
      ...(streamed ? { duplex: "half" } : {}),
    });

    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    headers.host = target.host;
    headers.connection = "close";
    // Nothing here decompresses, so the site is asked not to compress.
    headers["accept-encoding"] = "identity";
    const buffered =
      request.body === null || streamed
        ? undefined
        : Buffer.from(await request.arrayBuffer());
    if (buffered !== undefined)
      headers["content-length"] = String(buffered.byteLength);

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const outgoing = http.request({
        // No `agent` option, on purpose: with one, even `false`, Node builds
        // its own connection and never calls `createConnection`, and the
        // request would leave on a socket nobody judged.
        createConnection: () => socket,
        setHost: false,
        method: request.method,
        path: `${target.pathname}${target.search}`,
        headers,
      });
      const onAbort = (): void => {
        const reason = abortError(signal);
        outgoing.destroy(reason);
        socket.destroy();
        if (!settled) {
          settled = true;
          reject(reason);
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      outgoing.once("error", (cause: unknown) => {
        socket.destroy();
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(
          new TypeError("The request to the local site failed.", { cause }),
        );
      });
      outgoing.once("response", (incoming) => {
        if (settled) {
          incoming.destroy();
          return;
        }
        settled = true;
        incoming.once("close", () => {
          signal?.removeEventListener("abort", onAbort);
          socket.destroy();
        });
        const status = incoming.statusCode ?? 502;
        const answer = new Headers();
        for (
          let index = 0;
          index + 1 < incoming.rawHeaders.length;
          index += 2
        ) {
          const name = incoming.rawHeaders[index];
          const value = incoming.rawHeaders[index + 1];
          if (name === undefined || value === undefined) continue;
          try {
            answer.append(name, value);
          } catch {
            // A header the platform refuses is dropped, as `fetch` drops it.
          }
        }
        const empty = hasNoBody(request.method, status);
        if (empty) incoming.resume();
        try {
          const response = new Response(
            empty ? null : (Readable.toWeb(incoming) as unknown as BodyInit),
            {
              status,
              statusText: incoming.statusMessage ?? "",
              headers: answer,
            },
          );
          Object.defineProperty(response, "url", { value: target.href });
          resolve(response);
        } catch (cause) {
          incoming.destroy();
          reject(
            new TypeError("The local site returned an invalid response.", {
              cause,
            }),
          );
        }
      });

      if (buffered !== undefined) outgoing.end(buffered);
      else if (request.body === null) outgoing.end();
      else
        Readable.fromWeb(
          request.body as unknown as Parameters<typeof Readable.fromWeb>[0],
        )
          .once("error", (cause: Error) => outgoing.destroy(cause))
          .pipe(outgoing);
    });
  };

  const viaTrustedCertificate = async (
    target: URL,
    init: FetchInit,
  ): Promise<Response | undefined> => {
    const signal = init?.signal ?? undefined;
    if (aborted(signal)) throw abortError(signal);
    const socket = await connect(target, signal);
    return socket === undefined ? undefined : send(socket, target, init);
  };

  return async (input, init) => {
    const target = targetOf(input);
    const eligible =
      options.platform === "darwin" &&
      target?.protocol === "https:" &&
      isLocalDevelopmentHost(target.hostname);
    if (!eligible) return options.fetch(input, init);

    if (refused.has(target.origin)) {
      const direct = await viaTrustedCertificate(target, init);
      if (direct !== undefined) return direct;
      // No longer acceptable: let the runtime answer for itself.
      refused.delete(target.origin);
      return options.fetch(input, init);
    }
    try {
      return await options.fetch(input, init);
    } catch (error) {
      if (!refusedAsAuthority(error)) throw error;
      // A streamed body was handed to the refused attempt and cannot be sent
      // again; the next request to this origin skips that attempt.
      if (init?.body instanceof ReadableStream) throw error;
      const response = await viaTrustedCertificate(target, init);
      if (response === undefined) throw error;
      refused.add(target.origin);
      return response;
    }
  };
}

/** Every address `host` resolves to, hosts file included. */
export async function systemLookup(host: string): Promise<readonly string[]> {
  return (await lookup(host, { all: true })).map((entry) => entry.address);
}

/** Where Local keeps the certificate it created for each of its sites. */
export function localCertificatesDirectory(home: string): string {
  return join(
    home,
    "Library",
    "Application Support",
    "Local",
    "run",
    "router",
    "nginx",
    "certs",
  );
}

/**
 * Whether `certificate` is, byte for byte, one Local keeps in `directory`, and
 * was made for `host`.
 *
 * Local's "Trust" button is not what is consulted: on current macOS it adds
 * the certificate to a keychain without trust settings, so the system's own
 * verdict stays "not trusted" and the operator would have to set the trust by
 * hand. What Local wrote for the site is there without anyone doing anything,
 * and whoever can write in that folder is already the operator.
 *
 * Only certificates are read, never a key. A missing folder, an unreadable
 * file or a file that is not a certificate is simply not a match.
 */
export async function localKeepsCertificate(
  certificate: Uint8Array,
  host: string,
  directory: string,
): Promise<boolean> {
  if (certificate.byteLength === 0) return false;
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return false;
  }
  const presented = Buffer.from(certificate);
  for (const name of names) {
    if (!name.endsWith(".crt")) continue;
    try {
      const kept = new X509Certificate(await readFile(join(directory, name)));
      if (kept.raw.equals(presented) && kept.checkHost(host) !== undefined)
        return true;
    } catch {
      // Not a certificate, or not readable: not a match.
    }
  }
  return false;
}
