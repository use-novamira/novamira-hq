// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { CliError } from "../errors.js";
import { redactAbilityResult } from "../output/ability-result.js";
import { isSiteProfileName } from "../site-profiles.js";
import { type ResolveSiteCli } from "./resolve.js";
import { parseEnvelope, parseSitesList, siteCliChildEnv } from "./site-cli.js";
import { siteOperationArgs } from "./site-cli.js";
import { type ChildOutcomeKind, type SpawnChild } from "./spawn.js";

/** One site operation's budget: the child timer and the signal agree on it. */
const OPERATION_TIMEOUT_MS = 35_000;
const MAX_RESULT_BYTES = 1_048_576;

const NOT_STARTED =
  " Nothing was sent to the site. Repair or update Novamira HQ.";

/**
 * Why a child that did not exit on its own was stopped, in words an operator
 * can act on. One sentence for all five used to leave a slow site, an oversized
 * result and a CLI that never started looking the same. `started` says whether
 * the child can have reached the site before it stopped.
 */
const STOPPED: Readonly<
  Record<
    Exclude<ChildOutcomeKind, "exited">,
    { readonly message: string; readonly started: boolean }
  >
> = {
  timed_out: {
    message: `Novamira CLI was stopped after ${String(OPERATION_TIMEOUT_MS / 1000)} seconds without a complete result. The site may be slow or unreachable.`,
    started: true,
  },
  aborted: {
    message: `Novamira CLI was stopped after ${String(OPERATION_TIMEOUT_MS / 1000)} seconds without a complete result. The site may be slow or unreachable.`,
    started: true,
  },
  truncated: {
    message: `Novamira CLI returned a result larger than the ${String(MAX_RESULT_BYTES / 1_048_576)} MB Novamira HQ accepts for one operation, so it was discarded.`,
    started: true,
  },
  not_found: {
    message: `Novamira HQ could not find its bundled site CLI.${NOT_STARTED}`,
    started: false,
  },
  spawn_failed: {
    message: `Novamira HQ could not start its bundled site CLI.${NOT_STARTED}`,
    started: false,
  },
};

export type SiteOperation =
  | { readonly kind: "list" }
  | { readonly kind: "doctor" | "discover"; readonly site: string }
  | {
      readonly kind: "describe";
      readonly site: string;
      readonly ability: string;
    }
  | { readonly kind: "skill"; readonly site: string; readonly slug: string }
  | {
      readonly kind: "run";
      readonly site: string;
      readonly ability: string;
      readonly input: unknown;
      readonly approveDestructive: boolean;
    };

export interface SiteOperations {
  execute(operation: SiteOperation): Promise<unknown>;
}

/** CLI-only delegation. No local file arguments, site HTTP, credentials or retries. */
export function createSiteOperations(options: {
  readonly resolve: ResolveSiteCli;
  readonly spawn: SpawnChild;
  readonly environment: NodeJS.ProcessEnv;
}): SiteOperations {
  return {
    async execute(operation) {
      if (operation.kind !== "list" && !isSiteProfileName(operation.site))
        throw new CliError(
          "usage_error",
          "Choose an explicit valid Novamira site profile.",
        );
      const identifier =
        operation.kind === "describe" || operation.kind === "run"
          ? operation.ability
          : operation.kind === "skill"
            ? operation.slug
            : undefined;
      if (
        identifier !== undefined &&
        !/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,199}$/.test(identifier)
      )
        throw new CliError(
          "usage_error",
          "Invalid Ability name or skill slug.",
        );
      const input =
        operation.kind === "run" ? JSON.stringify(operation.input) : undefined;
      if (
        operation.kind === "run" &&
        (input === undefined || Buffer.byteLength(input) > 262144)
      )
        throw new CliError(
          "usage_error",
          "Ability input must be JSON within 256 KiB.",
        );
      const resolved = await options.resolve();
      if (!resolved)
        throw new CliError(
          "not_found",
          "Repair or update Novamira HQ to restore its bundled site CLI; hosting tools remain available.",
        );
      const outcome = await options.spawn({
        command: resolved.command,
        args: [...resolved.prefixArgs, ...siteOperationArgs(operation)],
        env: siteCliChildEnv(options.environment),
        timeoutMs: OPERATION_TIMEOUT_MS,
        maxStdoutBytes: MAX_RESULT_BYTES,
        maxStderrBytes: 32768,
        signal: AbortSignal.timeout(OPERATION_TIMEOUT_MS),
        ...(input === undefined ? {} : { input }),
      });
      const fail = (message: string, started = true): never => {
        // Only a mutation that can have reached the site is left in doubt.
        const uncertain = started && operation.kind === "run";
        throw new CliError(
          "provider_error",
          message +
            (uncertain
              ? " The operation may have executed. Verify the site with a read-only operation before repeating it."
              : ""),
          { retryable: false },
        );
      };
      if (outcome.kind !== "exited") {
        const stopped = STOPPED[outcome.kind];
        return fail(stopped.message, stopped.started);
      }
      const envelope = parseEnvelope(outcome.stdout);
      if (envelope.ok === "malformed")
        return fail("Novamira CLI returned an invalid response.");
      if (!envelope.ok) {
        const hint =
          envelope.code === "server_unsupported"
            ? "Check the site's Novamira version and AI Abilities. No reinstall or activation was attempted."
            : envelope.code === "confirmation_required"
              ? "Destructive execution requires explicit approval for this operation."
              : envelope.code === "usage_error"
                ? "The installed Novamira CLI may be incompatible; check its version."
                : "Check the selected site's connection and run the Novamira site doctor.";
        return fail(hint);
      }
      if (outcome.code !== 0)
        return fail("Novamira CLI exited unsuccessfully.");
      if (operation.kind === "list") {
        const profiles = parseSitesList(envelope.data);
        if (!profiles)
          return fail("Novamira CLI returned an invalid site list.");
        return profiles.map(({ name, siteUrl, origin }) => ({
          name,
          siteUrl,
          origin,
        }));
      }
      return {
        site: operation.site,
        untrustedSiteData: true,
        data: redactAbilityResult(
          envelope.data,
          operation.kind === "run" ? operation.ability : undefined,
        ),
      };
    },
  };
}
