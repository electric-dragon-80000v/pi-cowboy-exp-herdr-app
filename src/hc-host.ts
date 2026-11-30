/**
 * hc-host.ts — AgentHost + AgentView + PaneControl over herdr-core (`hc`).
 *
 * herdr-core is the terminal core behind Herdr Desktop. It has no workspaces,
 * tabs or worktrees: it runs terminals, and a terminal started with a `parent`
 * is that terminal's child — Herdr Desktop shows it beneath its parent's tab as
 * a sub-agent, and hc ends it with its parent. So every placement here is a
 * terminal of its own, started with the spawning session's own
 * `HC_TERMINAL_ID` as its parent. Nothing else decides where a child is filed:
 * two chats in one repository each get their own children.
 *
 * A placement runs the account's own login shell, the one a Herdr Desktop
 * terminal opens, and the harness types its launcher into it, exactly as it
 * would into a herdr pane; the agent's status comes from its own OSC 7501
 * reports (pi sends them), read back through `hc get`.
 *
 * Built once per parent session by the plugin factory.
 */

import fs from "node:fs";
import path from "node:path";
import type {
  AgentHost,
  AgentHostRef,
  AgentView,
  DeliverOutcome,
  ExecutionRuntime,
  HostObservation,
  LiveAttempt,
  PaneControl,
  PlacementCatalog,
  PlacementRecord,
  PlacementWorktree,
  ViewRequest,
} from "pi-cowboy/plugin";
import { removeGitWorktree } from "./git-worktree.js";

/**
 * The pane surface with the focus report beside it. `focusPane` is absent from
 * the peer's `PaneControl` until the release that publishes it, so it is
 * declared here rather than widening the peer contract locally.
 */
type HcPane = PaneControl & {
  focusPane(paneId: string): Promise<void>;
};
import {
  HcTerminals,
  shellInForeground,
  type HcTerminal,
  type ProcessGroupEntry,
} from "./hc/hc-terminals.js";
import { HcError, HcTransport, hcErrorKind } from "./hc/hc-transport.js";
import { createLogger } from "./log.js";
import { HERDR_CORE, hcTerminalId } from "./multiplexer.js";
import {
  AGENT_NAME_INDEX_MAX,
  HERDR_AGENT_NAME_MAX_LENGTH,
  agentNameWithIndex,
  isTaskAgentName,
} from "./names.js";
import { canonicalPath } from "./paths.js";
import type { PiSession } from "./pi-session.js";
import { errorMessage, sleep } from "./utils.js";

const log = createLogger("hc-host");

/** The label every terminal this plugin starts carries, so `hc ls` finds them. */
const OWNER_LABEL = "cowboy";
const OWNER_VALUE = "1";
/** The agent identity the terminal was started for (its hc name, kept even if renamed). */
const AGENT_LABEL = "cowboy.agent";
/** The checkout an adopted placement works in, and its main checkout. */
const CHECKOUT_LABEL = "cowboy.checkout";
const REPO_LABEL = "cowboy.repo";
/** The branch the checkout was on at placement time, so listings report identity rather than deriving it. */
const BRANCH_LABEL = "cowboy.branch";

/**
 * The shell a placement runs: the account's own shell, from the environment
 * rather than a program this plugin picks, as a login shell so the user's rc
 * applies. Naming it keeps the placement's shell visible in `hc get`. The
 * shell is the one a launcher types into, so it must be the shell the user
 * works in. Undefined when the environment names none: hc then starts the
 * machine's own shell, as it does for a Desktop terminal.
 */
export function placementShellArgv(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] | undefined {
  const shell = env.SHELL;
  return shell === undefined || shell === "" ? undefined : [shell, "-l"];
}

/** How long `start` watches for the agent to take the foreground before handing over (ms). */
const START_READY_TIMEOUT_MS = 15_000;
/** Attempts at typing a launch while the placement's shell is not in front yet. */
const START_ATTEMPTS = 8;
/** Delay before the next launch attempt, multiplied by the attempt (ms). */
const START_RETRY_DELAY_MS = 150;
/** Default budget for `waitUntilGone` (ms). */
const GONE_TIMEOUT_MS = 15_000;
/** Budget for a killed terminal to report finished before it is removed (ms). */
const KILL_SETTLE_TIMEOUT_MS = 5_000;
/** History lines `waitForOutput` searches. */
const OUTPUT_HISTORY_LINES = 200;

/** Tunables a test shortens; production uses the defaults. */
export interface HcRuntimeOptions {
  /** The platform the membership check reads process groups on. */
  readonly platform?: NodeJS.Platform;
  readonly pollIntervalMs?: number;
  /** How long a killed terminal has to finish before a close gives up. */
  readonly killSettleMs?: number;
  /** How many times a start waits for the placement's shell before refusing. */
  readonly startAttempts?: number;
  /** Delay before the next start attempt, multiplied by the attempt. */
  readonly startRetryDelayMs?: number;
}

type LiveTerminal = Extract<HcTerminal, { state: "live" }>;

/** Where an adopted placement's checkout lives, for releasing it with the placement. */
interface CheckoutCoordinates {
  readonly path: string;
  readonly repoCwd: string;
  readonly branch?: string;
}

/**
 * The hc name for an agent identity: hc allows 1-32 of `a-z 0-9 - _ .`,
 * starting with a letter or digit and not shaped like a terminal id (`t7`).
 * Branch-derived identities (`cow-<task>-<id>`) already qualify; a free-text
 * label is folded into that alphabet.
 */
export function hcTerminalName(identity: string): string {
  let name = identity
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, HERDR_AGENT_NAME_MAX_LENGTH)
    .replace(/-+$/, "");
  if (name === "" || /^t\d+[a-z]?$/.test(name)) {
    name = `cowboy-${name}`.slice(0, HERDR_AGENT_NAME_MAX_LENGTH);
  }
  return name;
}

/**
 * The names a placement may take, in order, numbered as herdr numbers its
 * spots: `<base>-1` up to `<base>-9`, with the bare base standing in for spot 1
 * only when no suffix fits the name limit.
 */
function spotNames(base: string): string[] {
  const names: string[] = [];
  for (let index = 1; index <= AGENT_NAME_INDEX_MAX; index++) {
    if (base.length + String(index).length + 1 > HERDR_AGENT_NAME_MAX_LENGTH) {
      if (index === 1) names.push(base);
      break;
    }
    names.push(agentNameWithIndex(base, index));
  }
  return names;
}

function quoteWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Whether a terminal is the one this runtime started for `ref`. */
function owns(terminal: HcTerminal, ref: AgentHostRef): boolean {
  return (
    terminal.labels[OWNER_LABEL] === OWNER_VALUE &&
    terminal.labels[AGENT_LABEL] === ref.name
  );
}

/**
 * A live terminal's agent state, or undefined when no agent runs there. The
 * root shell back in the foreground is an agent that has exited; a program
 * that reports no status is running but unreadable.
 */
function observationOf(terminal: HcTerminal): HostObservation | undefined {
  if (terminal.state === "finished") return undefined;
  if (shellInForeground(terminal)) return undefined;
  switch (terminal.status) {
    case "idle":
    case "working":
    case "blocked":
    case "done":
      return { state: terminal.status };
    case "error":
    case null:
      return { state: "unknown" };
  }
}

function checkoutOf(terminal: HcTerminal): CheckoutCoordinates | undefined {
  const { labels } = terminal;
  if (
    !Object.hasOwn(labels, CHECKOUT_LABEL) ||
    !Object.hasOwn(labels, REPO_LABEL)
  )
    return undefined;
  const branch = Object.hasOwn(labels, BRANCH_LABEL)
    ? labels[BRANCH_LABEL]
    : undefined;
  return {
    path: labels[CHECKOUT_LABEL],
    repoCwd: labels[REPO_LABEL],
    ...(branch === undefined || branch === "" ? {} : { branch }),
  };
}

function canonical(value: string): string {
  return canonicalPath(value) ?? path.resolve(value);
}

/** The hc surface every part of the runtime shares. */
class HcRuntimeCore {
  readonly terminals: HcTerminals;
  readonly platform: NodeJS.Platform;
  readonly pollIntervalMs: number;
  readonly killSettleMs: number;
  readonly startAttempts: number;
  readonly startRetryDelayMs: number;

  constructor(
    readonly pi: PiSession,
    options: HcRuntimeOptions,
  ) {
    this.terminals = new HcTerminals(new HcTransport(pi));
    this.platform = options.platform ?? process.platform;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.killSettleMs = options.killSettleMs ?? KILL_SETTLE_TIMEOUT_MS;
    this.startAttempts = options.startAttempts ?? START_ATTEMPTS;
    this.startRetryDelayMs = options.startRetryDelayMs ?? START_RETRY_DELAY_MS;
  }

  /** Poll until `probe` answers, or undefined once `timeoutMs` has passed. */
  async poll<T>(
    timeoutMs: number,
    probe: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const answer = await probe();
      if (answer !== undefined) return answer;
      if (Date.now() >= deadline) return undefined;
      await sleep(this.pollIntervalMs);
    }
  }

  /** The live terminal a pane address names, or undefined when it is not live. */
  async liveTerminal(paneId: string): Promise<LiveTerminal | undefined> {
    const terminal = await this.terminals.get(paneId);
    return terminal?.state === "live" ? terminal : undefined;
  }

  /** Every terminal this plugin started, finished ones included, read in full. */
  async ownedTerminals(): Promise<HcTerminal[]> {
    const rows = await this.terminals.list({ [OWNER_LABEL]: OWNER_VALUE });
    const out: HcTerminal[] = [];
    for (const row of rows) {
      const terminal = await this.terminals.get(row.address);
      if (terminal !== undefined) out.push(terminal);
    }
    return out;
  }

  /**
   * Kill and remove a terminal; answers false when it is still live after the
   * settle window. Killing a finished terminal is a no-op and a terminal hc no
   * longer has is already gone, so this is idempotent.
   */
  async close(address: string): Promise<boolean> {
    await this.terminals.kill(address);
    const settled = await this.poll(this.killSettleMs, async () => {
      const terminal = await this.terminals.get(address);
      return terminal === undefined || terminal.state === "finished"
        ? true
        : undefined;
    });
    if (settled !== true) return false;
    await this.terminals.remove(address);
    return true;
  }
}

function createHcView(pi: PiSession): AgentView {
  return {
    // herdr-app drives the window; `agent.focus` shows a sub-agent beneath
    // its parent's tab, which is where an unlabeled child lives.
    focus: async (ref) => {
      const result = await pi.exec(
        "herdr-app",
        ["do", "agent.focus", "--terminal", ref.paneId],
        { timeout: 15_000 },
      );
      if (result.code !== 0) {
        const printed = (result.stderr.trim() || result.stdout.trim()).slice(
          0,
          300,
        );
        throw new HcError(
          `herdr-app could not show terminal ${ref.paneId}${printed === "" ? "" : `: ${printed}`}`,
          undefined,
        );
      }
    },
  };
}

function createHcHost(core: HcRuntimeCore): AgentHost {
  const { terminals, pi } = core;
  /** Checkouts adopted by this session's placements, by terminal address. */
  const checkouts = new Map<string, CheckoutCoordinates>();

  const observe = async (
    ref: AgentHostRef,
  ): Promise<HostObservation | undefined> => {
    const terminal = await terminals.get(ref.paneId);
    if (terminal === undefined || !owns(terminal, ref)) return undefined;
    return observationOf(terminal);
  };

  /**
   * Close the terminal `ref` names, when it is still the one this runtime
   * started. Answers whether the address is now free of a live terminal: one
   * that is not this agent's is left running and answers false.
   */
  const closeOwned = async (ref: AgentHostRef): Promise<boolean> => {
    const terminal = await terminals.get(ref.paneId);
    if (terminal === undefined) return true;
    if (!owns(terminal, ref)) return terminal.state === "finished";
    return core.close(ref.paneId);
  };

  /**
   * Whether another of this plugin's live terminals works in `checkout`. A
   * failed read answers yes: a sibling that cannot be ruled out is not one a
   * release may remove the checkout from under.
   */
  const hasSiblingIn = async (
    checkout: string,
    self: string,
  ): Promise<boolean> => {
    try {
      const wanted = canonical(checkout);
      return (await core.ownedTerminals()).some((terminal) => {
        if (terminal.address === self || terminal.state !== "live")
          return false;
        const siblingCheckout = checkoutOf(terminal);
        if (siblingCheckout === undefined) return false;
        return canonical(siblingCheckout.path) === wanted;
      });
    } catch {
      return true;
    }
  };

  return {
    hostAt: async (request: ViewRequest): Promise<AgentHostRef> => {
      const parent = hcTerminalId();
      if (parent === undefined) {
        throw new HcError(
          "cannot place an agent: this process has no HC_TERMINAL_ID, so there is no herdr-core terminal to file it under",
          undefined,
        );
      }
      const cwd = request.checkout?.path ?? request.cwd;
      // The identity is what cleanup later names the agent by (its branch);
      // the terminal's hc name is only a free spot derived from it.
      const identity = request.name ?? request.label;
      const base = hcTerminalName(identity);
      const shell = placementShellArgv(process.env);
      for (const name of spotNames(base)) {
        let address: string;
        try {
          address = await terminals.run({
            name,
            cwd,
            parent,
            outliveParent: true,
            labels: {
              [OWNER_LABEL]: OWNER_VALUE,
              [AGENT_LABEL]: identity,
              ...(request.checkout === undefined
                ? {}
                : {
                    [CHECKOUT_LABEL]: request.checkout.path,
                    [REPO_LABEL]: request.checkout.repoCwd,
                    [BRANCH_LABEL]: request.checkout.branch,
                  }),
            },
            ...(shell === undefined ? {} : { argv: shell }),
          });
        } catch (err) {
          // hc keeps names unique among live terminals, so a taken name is
          // the next spot's turn rather than a failure.
          if (hcErrorKind(err) === "name_taken") continue;
          throw err;
        }
        if (request.checkout !== undefined) {
          checkouts.set(address, {
            path: request.checkout.path,
            repoCwd: request.checkout.repoCwd,
            branch: request.checkout.branch,
          });
        }
        return {
          multiplexer: HERDR_CORE,
          name: identity,
          paneId: address,
          // hc has no workspaces: the terminal is the whole placement, so it is
          // the space cleanup tears down and the only tenant in it.
          workspaceId: address,
          paneCreated: true,
        };
      }
      throw new HcError(
        `"${base}" has no free terminal name left (spots 1-${AGENT_NAME_INDEX_MAX}) — stop or clean one up before spawning another`,
        "name_taken",
      );
    },

    start: async (ref, options) => {
      // A placement's shell is not always in front when the launch arrives:
      // `prepare` types a proof into the pane, and a shell coming up forks for
      // its own startup. herdr answers this by refusing a start into a pane
      // that is not an available shell and letting pi-cowboy retry that as
      // transient; hc has no start of its own, so the same wait is here.
      let busy: LiveTerminal | undefined;
      for (let attempt = 1; ; attempt++) {
        const terminal = await core.liveTerminal(ref.paneId);
        if (terminal === undefined || !owns(terminal, ref)) {
          throw new HcError(
            `cannot start ${options.name}: terminal ${ref.paneId} is not this agent's placement any more`,
            "not_found",
          );
        }
        if (shellInForeground(terminal)) break;
        busy = terminal;
        if (attempt >= core.startAttempts) {
          throw new HcError(
            `cannot start ${options.name}: terminal ${ref.paneId} is already running ${busy.foreground?.name ?? "a program"}`,
            undefined,
          );
        }
        await sleep(attempt * core.startRetryDelayMs);
      }
      // The kind is the command typed into the placement's shell, so a
      // harness's launcher function (installed by `prepare` under that name)
      // resolves it ahead of any binary on PATH.
      await terminals.send(
        ref.paneId,
        [options.agentMultiplexerKind, ...options.piArgs]
          .map(quoteWord)
          .join(" "),
      );
      // Returns once the agent holds the foreground. A slow boot is not a
      // failed one: retrying would start a second agent, so a launch that has
      // not shown itself within the budget is left to the supervisor.
      const started = await core.poll(START_READY_TIMEOUT_MS, async () => {
        const now = await terminals.get(ref.paneId);
        if (now === undefined || now.state === "finished") return "ended";
        return shellInForeground(now) ? undefined : "running";
      });
      if (started === "ended") {
        throw new HcError(
          `terminal ${ref.paneId} ended while ${options.name} was starting`,
          "finished",
        );
      }
      if (started === undefined) {
        log.debug("agent not yet in the foreground", { paneId: ref.paneId });
      }
    },

    observe,

    waitUntilGone: async (ref, options) => {
      const gone = await core.poll(
        options?.timeoutMs ?? GONE_TIMEOUT_MS,
        async () => {
          try {
            return (await observe(ref)) === undefined ? true : undefined;
          } catch {
            // Unreadable is not gone.
            return undefined;
          }
        },
      );
      return gone === true;
    },

    release: async (ref, scope) => {
      try {
        if (scope === "placement") {
          return ref.paneCreated ? await closeOwned(ref) : true;
        }
        const terminal = await terminals.get(ref.paneId);
        const checkout =
          checkouts.get(ref.paneId) ??
          (terminal !== undefined && owns(terminal, ref)
            ? checkoutOf(terminal)
            : undefined);
        if (checkout === undefined) {
          log.debug("no checkout recorded for placement", {
            paneId: ref.paneId,
          });
          return false;
        }
        if (await hasSiblingIn(checkout.path, ref.paneId)) return false;
        if (!(await closeOwned(ref))) return false;
        await removeGitWorktree(pi, checkout.repoCwd, checkout.path);
        if (fs.existsSync(checkout.path)) return false;
        checkouts.delete(ref.paneId);
        return true;
      } catch (err) {
        log.debug("release failed", {
          paneId: ref.paneId,
          scope,
          error: errorMessage(err),
        });
        return false;
      }
    },

    isAttached: async (worktreePath, opts) => {
      const wanted = canonical(worktreePath);
      const wantedRepo =
        opts?.repoCwd === undefined ? undefined : canonical(opts.repoCwd);
      return (await core.ownedTerminals()).some((terminal) => {
        if (terminal.state !== "live") return false;
        const checkout = checkoutOf(terminal);
        if (checkout === undefined) return false;
        if (
          wantedRepo !== undefined &&
          canonical(checkout.repoCwd) !== wantedRepo
        )
          return false;
        return canonical(checkout.path) === wanted;
      });
    },

    findAttempts: async (taskSlug): Promise<LiveAttempt[]> => {
      let rows;
      try {
        rows = await terminals.list({ [OWNER_LABEL]: OWNER_VALUE });
      } catch {
        return [];
      }
      const attempts: LiveAttempt[] = [];
      for (const row of rows) {
        if (row.state !== "live") continue;
        if (row.name !== undefined && isTaskAgentName(row.name, taskSlug)) {
          attempts.push({ name: row.name });
          continue;
        }
        const base = path.basename(row.cwd);
        if (isTaskAgentName(base, taskSlug)) attempts.push({ name: base });
      }
      return attempts;
    },
  };
}

/**
 * The key name that writes one character without Enter, or undefined when
 * herdr-core has no key for it. Letters shift, digits and unshifted
 * punctuation type literally, and control bytes travel as ctrl names or
 * named keys; everything else (shifted symbols, DEL, RS/US, non-ASCII)
 * has no key and is refused rather than mistyped.
 */
function sendTextKey(character: string): string | undefined {
  const code = character.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) return character;
  if (code >= 0x41 && code <= 0x5a) return `shift+${character.toLowerCase()}`;
  if (code >= 0x30 && code <= 0x39) return character;
  switch (character) {
    case " ":
      return "space";
    case "\t":
      return "tab";
    case "\n":
      return "ctrl+j";
    case "\r":
      return "enter";
    case "\x00":
      return "ctrl+space";
    case "-":
    case "=":
    case "[":
    case "]":
    case ";":
    case "'":
    case "/":
    case "`":
    case "\\":
    case ",":
    case ".":
      return character;
    case "\x1c":
      return "ctrl+\\";
    case "\x1d":
      return "ctrl+]";
    default:
      break;
  }
  if (code >= 0x01 && code <= 0x1a)
    return `ctrl+${String.fromCharCode(code + 0x60)}`;
  return undefined;
}

/**
 * Map literal text to one `hc keys` name per character. Throws naming the
 * refused code points before anything is written, so a `sendText` never
 * lands half-typed.
 */
function textToKeys(paneId: string, text: string): string[] {
  const keys: string[] = [];
  const refused: string[] = [];
  for (const character of text) {
    const key = sendTextKey(character);
    if (key === undefined) {
      const point = character
        .codePointAt(0)!
        .toString(16)
        .toUpperCase()
        .padStart(4, "0");
      refused.push(`U+${point} ${JSON.stringify(character)}`);
    } else {
      keys.push(key);
    }
  }
  if (refused.length > 0) {
    throw new HcError(
      `cannot submit text to terminal ${paneId}: herdr-core has no keys for ${refused.join(", ")}`,
      undefined,
    );
  }
  return keys;
}

function notSubmitted(detail: string): DeliverOutcome {
  return { kind: "not-submitted", detail: `${detail}; nothing was submitted.` };
}

/**
 * Whether `pid` is a member of the terminal's foreground process group. hc
 * names only the group's leader, so a nested agent — the freebuff launcher's
 * child, its grandchildren — is never the reported pid; membership is read
 * from the core machine's own process table, where the leader's pid is the
 * group's id. Refuses (throws) when the answer is no or cannot be read: an
 * unverifiable foreground is never typed into.
 */
async function confirmForegroundMember(
  terminals: HcTerminals,
  terminal: LiveTerminal,
  paneId: string,
  pid: number,
  platform: NodeJS.Platform,
): Promise<void> {
  const leader = terminal.foreground?.pid;
  if (leader === undefined || leader === terminal.pid) {
    throw new HcError(
      `Expected process ${pid} is not in pane ${paneId}'s foreground`,
      undefined,
    );
  }
  if (platform === "win32") {
    throw new HcError(
      `cannot confirm process ${pid} is in terminal ${paneId}'s foreground on Windows (no POSIX process groups); refusing to submit`,
      undefined,
    );
  }
  let groups: readonly ProcessGroupEntry[];
  try {
    groups = await terminals.processGroups();
  } catch (err) {
    throw new HcError(
      `cannot confirm process ${pid} is in terminal ${paneId}'s foreground (${errorMessage(err)}); refusing to submit`,
      undefined,
    );
  }
  if (!groups.some((entry) => entry.pid === pid && entry.pgid === leader)) {
    throw new HcError(
      `Expected process ${pid} is not in pane ${paneId}'s foreground`,
      undefined,
    );
  }
}

function createHcPane(core: HcRuntimeCore): HcPane {
  const { terminals } = core;

  const waitFor = async (
    paneId: string,
    output: string,
    lines: number,
    timeoutMs: number,
  ): Promise<void> => {
    const seen = await core.poll(timeoutMs, async () =>
      (await terminals.read(paneId, lines)).includes(output) ? true : undefined,
    );
    if (seen !== true) {
      throw new HcError(
        `terminal ${paneId} did not print "${output}" within ${timeoutMs}ms`,
        "timeout",
      );
    }
  };

  return {
    kind: HERDR_CORE,
    // Shell typing is only for the placement's own prompt: a command typed
    // while an agent holds the foreground would arrive as a chat message.
    run: async (paneId, command) => {
      const terminal = await core.liveTerminal(paneId);
      if (terminal === undefined) {
        throw new HcError(`terminal ${paneId} is not live`, "not_found");
      }
      if (!shellInForeground(terminal)) {
        throw new HcError(
          `refusing to type a shell command into terminal ${paneId}: ${terminal.foreground?.name ?? "a program"} holds its foreground`,
          undefined,
        );
      }
      await terminals.send(paneId, command);
    },
    // A harness's exit keys belong to its TUI. With the shell back in front
    // there is no agent to press them at, and pressing ctrl+d there would end
    // the placement's shell instead.
    sendKeys: async (paneId, keys) => {
      const terminal = await core.liveTerminal(paneId);
      if (terminal === undefined || shellInForeground(terminal)) return;
      await terminals.keys(paneId, keys);
    },
    // Delivered only to an agent that says what it is doing. The shell in
    // front, a program that reports no status, or one waiting on an approval
    // is refused before anything is typed; idle and working are re-checked by
    // hc itself (`--if`) in the same call that types, so a status change in
    // between refuses rather than lands.
    promptAgent: async (paneId, message): Promise<DeliverOutcome> => {
      let terminal: LiveTerminal | undefined;
      try {
        terminal = await core.liveTerminal(paneId);
      } catch (err) {
        return notSubmitted(
          `herdr-core could not read terminal ${paneId} (${errorMessage(err)})`,
        );
      }
      if (terminal === undefined) {
        return notSubmitted(`terminal ${paneId} is not live`);
      }
      if (shellInForeground(terminal)) {
        return notSubmitted(
          `terminal ${paneId} is at its shell prompt, not an agent`,
        );
      }
      switch (terminal.status) {
        case null:
          return notSubmitted(
            `the program in terminal ${paneId} reports no status, so an approval dialog cannot be ruled out`,
          );
        case "blocked":
          return notSubmitted(
            `the agent in terminal ${paneId} is waiting on an approval`,
          );
        case "idle":
        case "working":
        case "done":
        case "error":
          break;
      }
      // done and error are turn ends hc's `--if` cannot name; between them
      // and idle the agent is waiting for input, and hc still refuses blocked.
      const onlyIf = terminal.status === "working" ? "working" : "idle";
      const precondition =
        terminal.status === "idle" || terminal.status === "working"
          ? onlyIf
          : undefined;
      try {
        await terminals.send(paneId, message, precondition);
        return { kind: "submitted" };
      } catch (err) {
        const kind = hcErrorKind(err);
        return notSubmitted(
          `the agent's terminal did not take the message (${kind === undefined ? "" : `${kind}: `}${errorMessage(err)})`,
        );
      }
    },
    // Raw bytes without Enter, composed from key names: hc's `send` always
    // submits, and only `keys` writes without it. Every character maps to
    // one key up front, so an unmappable one fails before anything is
    // written. Shift is letters-only on herdr-core, so shifted symbols,
    // non-ASCII, and the bytes with no key at all are refused, never
    // mistyped. Control bytes travel as themselves and the pane's own line
    // discipline interprets them, exactly as with the TUI's raw write.
    sendText: async (paneId, text) => {
      if (text === "") return;
      if (text.includes("\u001b"))
        throw new HcError(
          `cannot send an escape sequence to terminal ${paneId}: report focus through focusPane`,
          undefined,
        );
      await terminals.keys(paneId, textToKeys(paneId, text));
    },
    // The terminal-focus report, in its own write. Keys, not paste: only key
    // events carry the sequence Freebuff reads as focus, where a pasted
    // `ESC [ I` lands in its composer as literal text. The bytes belong to
    // the multiplexer, so a harness never composes them, and they stay apart
    // from the message so the focus transition cannot discard it. This never
    // focuses the human's desktop — that is `view.focus`.
    focusPane: async (paneId) => {
      await terminals.keys(paneId, ["esc", "[", "shift+i"]);
    },
    // The pane surface's one write: the text is bytes, the Enter is the key
    // that commits them. hc's `send` types both as one ordered call (paste
    // plus Enter): the paste carries the full alphabet — quotes, underscore,
    // shifted symbols — that `hc keys` has no names for, and a live probe
    // shows the `ESC` of a focus report survives the paste. The harness
    // sends that report in its own `sendText` write first, so the body here
    // travels clean. Unlike the TUI's `send-text`, gap, re-verify,
    // `send-keys enter` split there is no second check point after the text;
    // the foreground check is best-effort, never atomic with the write.
    // hc names only the foreground group's leader, so a nested agent passes
    // by group membership (its pid shares the leader's pgid in the core
    // machine's process table), exactly the TUI's `foreground_processes` check.
    submit: async (paneId, text, pid, signal) => {
      if (
        !Number.isSafeInteger(pid) ||
        pid <= 0 ||
        Array.from(text).some((character) => {
          const code = character.charCodeAt(0);
          // LF is a newline in a TUI's composer, never its submit key (that is CR).
          // Escape is refused: terminal focus travels only through `focusPane`.
          return (code < 32 && code !== 0x0a) || code === 127;
        })
      ) {
        throw new HcError(
          "Cannot submit pane text with an invalid process id or control characters",
          undefined,
        );
      }
      signal.throwIfAborted();
      const terminal = await core.liveTerminal(paneId);
      if (terminal === undefined) {
        throw new HcError(`terminal ${paneId} is not live`, "not_found");
      }
      if (terminal.foreground?.pid !== pid) {
        await confirmForegroundMember(
          terminals,
          terminal,
          paneId,
          pid,
          core.platform,
        );
      }
      signal.throwIfAborted();
      // Paste, not key events: only the paste carries the full alphabet.
      // The harness already sent any focus report via `sendText`, so the
      // body travels clean and the fused Enter commits it.
      await terminals.send(paneId, text);
    },
    waitForVisibleOutput: (paneId, output, timeoutMs) =>
      waitFor(paneId, output, 0, timeoutMs),
    waitForOutput: (paneId, output, timeoutMs) =>
      waitFor(paneId, output, OUTPUT_HISTORY_LINES, timeoutMs),
  };
}

/**
 * herdr-core's placements: the terminals this plugin started. Each is its own
 * space, so a record's workspace is its own address.
 */
function createHcPlacements(core: HcRuntimeCore): PlacementCatalog {
  return {
    multiplexer: HERDR_CORE,
    canonicalizePath: canonical,
    listWorktrees: async (): Promise<PlacementWorktree[]> => {
      const seen = new Map<string, PlacementWorktree>();
      for (const terminal of await core.ownedTerminals()) {
        const checkout = checkoutOf(terminal);
        if (checkout === undefined) continue;
        const canonicalCheckout = canonical(checkout.path);
        if (!seen.has(canonicalCheckout)) {
          seen.set(canonicalCheckout, {
            path: canonicalCheckout,
            branch: checkout.branch ?? path.basename(checkout.path),
            workspaceId: terminal.address,
          });
        }
      }
      return [...seen.values()];
    },
    listPlacements: async (): Promise<PlacementRecord[]> =>
      (await core.ownedTerminals()).flatMap((terminal) => {
        const observation = observationOf(terminal);
        if (observation === undefined) return [];
        return [
          {
            name: terminal.labels[AGENT_LABEL] ?? terminal.name,
            state: observation.state,
            workspaceId: terminal.address,
            cwd: terminal.cwd,
            paneId: terminal.address,
          },
        ];
      }),
    observePane: async (paneId) => {
      const terminal = await core.terminals.get(paneId);
      return terminal === undefined ? undefined : observationOf(terminal);
    },
  };
}

export function createHcRuntime(
  pi: PiSession,
  options: HcRuntimeOptions = {},
): ExecutionRuntime {
  const core = new HcRuntimeCore(pi, options);
  return {
    host: createHcHost(core),
    view: createHcView(pi),
    pane: createHcPane(core),
    placements: createHcPlacements(core),
    multiplexer: HERDR_CORE,
  };
}
