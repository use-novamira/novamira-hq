// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

const LOCAL_SUFFIXES = [".local", ".test", ".localhost"] as const;

/**
 * A name reserved for local development (`*.local`, `*.test`, `*.localhost`,
 * `localhost`), never an address. Where the name points is a separate
 * question, answered by whoever is about to connect to it.
 */
export function isLocalDevelopmentHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost") return true;
  return LOCAL_SUFFIXES.some(
    (suffix) => host.length > suffix.length && host.endsWith(suffix),
  );
}
