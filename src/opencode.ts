/**
 * opencode.ts — the opencode variant this plugin registers: opencode's own
 * launch, steered through herdr-core's pane surface.
 *
 * opencode reports no OSC 7501 status to hc, so pi-cowboy's agent surface
 * refuses every message into it — a program that says nothing could be sitting
 * on an approval dialog. That refusal is right for the agent surface and wrong
 * for opencode, whose composer reads a paste whether or not its status is
 * known. Steering therefore goes through the pane surface, the way Freebuff's
 * own harness steers it: the text and its Enter travel as one paste into the
 * process holding the terminal's foreground, and the multiplexer re-checks that
 * pid as it writes.
 *
 * Every other member is the base's — staging, argv, config codec, model list,
 * stop keys — so the variant is opencode with a different steering route, not a
 * second implementation of it. It is one of opencode's config sections, so
 * `[harness.opencode-herdr-core]` configures it.
 */

import type { DeliverOutcome, HarnessDerivation } from "pi-cowboy/plugin";
import type { HcPane } from "./hc-host.js";
import { HERDR_CORE } from "./multiplexer.js";

/** The harness id a spawn names to run opencode under herdr-core. */
export const OPENCODE_VARIANT_ID = "opencode-herdr-core";

/**
 * opencode with this plugin's steering: the base's launch, and a steer that
 * pastes instead of asking the agent surface for a status no opencode reports.
 */
export function opencodeHerdrCoreVariant(): HarnessDerivation {
  return {
    id: OPENCODE_VARIANT_ID,
    displayName: "OpenCode (herdr-core)",
    base: "opencode",
    steer: async (request, next) => {
      const { pane, paneId, message, signal } = request;
      // Another multiplexer runs opencode through its own agent surface.
      if (pane.kind !== HERDR_CORE) return next(request);
      const hc = pane as HcPane;
      if (hc.submit === undefined) return next(request);
      let pid: number | undefined;
      try {
        pid = await hc.foregroundPid(paneId);
      } catch (error) {
        return notSubmitted(
          `herdr-core could not read terminal ${paneId} (${reason(error)})`,
        );
      }
      if (pid === undefined) {
        return notSubmitted(
          `terminal ${paneId} is at its shell prompt, not an agent`,
        );
      }
      try {
        // No focus report first: hc's report is a bare Escape, which a composer
        // that may be mid-turn would read as its interrupt key. Delivery is the
        // paste and its Enter, nothing else.
        await hc.submit(paneId, message, pid, signal);
        return { kind: "submitted" };
      } catch (error) {
        return notSubmitted(
          `terminal ${paneId} did not take the message (${reason(error)})`,
        );
      }
    },
  };
}

/** hc's own refusal shape: nothing was typed, and the reason says what stopped it. */
function notSubmitted(detail: string): DeliverOutcome {
  return { kind: "not-submitted", detail: `${detail}; nothing was submitted.` };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
