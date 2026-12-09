import { stdin as processInput, stdout as processOutput } from "node:process";
import readline from "node:readline/promises";
import {
  type AuthStatusResult,
  type LoginStartResult,
  unwrapCoopMitIdAppLink,
} from "./auth.js";

export type TuiStep = 1 | 2 | 3 | 4;

export interface LoginTuiAuth {
  getStatus(): Promise<AuthStatusResult>;
  startLogin(options?: {
    redirectUriIndex?: number;
    extraScopes?: string[];
  }): Promise<LoginStartResult>;
  completeLogin(
    callbackUrlOrCode: string,
    stateOverride?: string
  ): Promise<AuthStatusResult>;
}

export interface LoginTuiOptions {
  authManager: LoginTuiAuth;
  preferredChains?: string[];
  ask?: (prompt: string) => Promise<string | null>;
  write?: (text: string) => void;
  color?: boolean;
  width?: number;
}

export type LoginTuiResult =
  | { cancelled: true }
  | { cancelled: false; status: AuthStatusResult };

export type BorderTone = "cyan" | "yellow" | "green" | "red" | "dim";
export type LineTone = "normal" | "bold" | "warn" | "danger" | "success" | "dim" | "cyan";

export type BoxLine = string | { text: string; tone?: LineTone };

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1B\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function ansi(enabled: boolean, code: string, text: string): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function toneText(enabled: boolean, tone: LineTone | undefined, text: string): string {
  switch (tone) {
    case "bold":
      return ansi(enabled, "1", text);
    case "warn":
      return ansi(enabled, "1;33", text);
    case "danger":
      return ansi(enabled, "1;31", text);
    case "success":
      return ansi(enabled, "1;32", text);
    case "dim":
      return ansi(enabled, "2", text);
    case "cyan":
      return ansi(enabled, "1;36", text);
    default:
      return text;
  }
}

function borderColorCode(tone: BorderTone): string {
  switch (tone) {
    case "cyan":
      return "36";
    case "yellow":
      return "33";
    case "green":
      return "32";
    case "red":
      return "31";
    case "dim":
      return "2";
  }
}

export function wrapText(text: string, maxWidth: number): string[] {
  if (maxWidth <= 4 || text.length === 0) {
    return [text];
  }

  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (stripAnsi(rawLine).length <= maxWidth) {
      out.push(rawLine);
      continue;
    }

    const indentMatch = rawLine.match(/^(\s*(?:[-•*]|\d+\.)\s+|\s+)/);
    const firstPrefix = indentMatch ? indentMatch[0] : "";
    const continuationPrefix = " ".repeat(
      Math.min(firstPrefix.length, Math.max(0, Math.floor(maxWidth / 3)))
    );

    const trimmed = rawLine.slice(firstPrefix.length).trim();
    const words = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
    if (words.length === 0) {
      out.push(rawLine.slice(0, maxWidth));
      continue;
    }

    let current = firstPrefix;
    for (const word of words) {
      const candidate =
        current === firstPrefix || current.trim().length === 0
          ? `${current}${word}`
          : `${current} ${word}`;

      if (stripAnsi(candidate).length <= maxWidth) {
        current = candidate;
      } else {
        if (current.trim().length > 0) {
          out.push(current);
          current = `${continuationPrefix}${word}`;
        } else {
          // Single unbroken word longer than maxWidth: push as-is
          out.push(candidate);
          current = continuationPrefix;
        }
      }
    }
    if (current.trim().length > 0) {
      out.push(current);
    }
  }
  return out;
}

export function renderBox(options: {
  title?: string;
  lines: BoxLine[];
  borderTone?: BorderTone;
  width?: number;
  color?: boolean;
}): string {
  const width = Math.max(40, options.width ?? 76);
  const color = options.color ?? false;
  const borderTone = options.borderTone ?? "cyan";
  const borderCode = borderColorCode(borderTone);
  const innerWidth = width - 4; // "│ " + content + " │"

  const b = (s: string) => ansi(color, borderCode, s);

  let topBorder: string;
  if (options.title) {
    const label = ` ${options.title} `;
    const remaining = Math.max(2, width - 3 - stripAnsi(label).length);
    topBorder =
      b("╭─") +
      ansi(color, `1;${borderCode}`, label) +
      b("─".repeat(remaining) + "╮");
  } else {
    topBorder = b("╭" + "─".repeat(width - 2) + "╮");
  }

  const bodyLines: string[] = [];
  for (const entry of options.lines) {
    const rawText = typeof entry === "string" ? entry : entry.text;
    const lineTone = typeof entry === "string" ? "normal" : entry.tone;
    const wrapped = wrapText(rawText, innerWidth);
    for (const line of wrapped) {
      const visibleLen = stripAnsi(line).length;
      const pad = " ".repeat(Math.max(0, innerWidth - visibleLen));
      bodyLines.push(`${b("│")} ${toneText(color, lineTone, line)}${pad} ${b("│")}`);
    }
  }

  const bottomBorder = b("╰" + "─".repeat(width - 2) + "╯");
  return [topBorder, ...bodyLines, bottomBorder].join("\n");
}

export function renderStepper(currentStep: TuiStep, color = false): string {
  const labels: Array<{ step: TuiStep; name: string }> = [
    { step: 1, name: "1. Email/Phone" },
    { step: 2, name: "2. MitID" },
    { step: 3, name: "3. Finish OAuth" },
    { step: 4, name: "4. Done" },
  ];

  const parts = labels.map(({ step, name }) => {
    if (step < currentStep || (currentStep === 4 && step === 4)) {
      return ansi(color, "1;32", `✔ ${name}`);
    }
    if (step === currentStep) {
      return ansi(color, "1;36", `● ${name}`);
    }
    return ansi(color, "2", `○ ${name}`);
  });

  const sep = ansi(color, "2", "  ─  ");
  return parts.join(sep);
}

export function renderUrlBlock(
  label: string,
  url: string,
  width = 76,
  color = false
): string {
  const cleanLabel = `▸ ${label}`;
  const dashCount = Math.max(4, width - cleanLabel.length - 1);
  const header =
    ansi(color, "1;36", cleanLabel) + " " + ansi(color, "2", "─".repeat(dashCount));
  const footer = ansi(color, "2", "─".repeat(width));
  // Keep the URL completely free of side borders so triple-click / drag selection stays clean.
  return `${header}\n\n${url}\n\n${footer}`;
}

export function formatExpiry(
  expiresAt: string | null,
  nowMs = Date.now()
): string {
  if (!expiresAt) return "Unknown";
  const ms = Date.parse(expiresAt);
  if (Number.isNaN(ms)) return expiresAt;

  const isoShort = new Date(ms)
    .toISOString()
    .replace("T", " ")
    .slice(0, 16) + " UTC";

  const diffMs = ms - nowMs;
  const absMins = Math.round(Math.abs(diffMs) / 60_000);
  let rel: string;
  if (absMins < 1) {
    rel = "just now";
  } else if (absMins < 60) {
    rel = `${absMins} min`;
  } else if (absMins < 24 * 60) {
    const hrs = Math.round(absMins / 60);
    rel = `${hrs} hour${hrs === 1 ? "" : "s"}`;
  } else {
    const days = Math.round(absMins / (24 * 60));
    rel = `${days} day${days === 1 ? "" : "s"}`;
  }

  return diffMs >= 0 ? `${isoShort} (in ${rel})` : `${isoShort} (expired ${rel} ago)`;
}

export function renderStatusCard(
  status: AuthStatusResult,
  preferredChains: string[] = [],
  width = 76,
  color = false
): string {
  const isReady = status.authenticated && !status.isExpired;
  const title = status.authenticated
    ? status.isExpired
      ? "COOP Session Status (Expired)"
      : "COOP Account Connected"
    : "COOP Account Status (Not Logged In)";

  const borderTone: BorderTone = isReady
    ? "green"
    : status.authenticated
      ? "yellow"
      : "red";

  const lines: BoxLine[] = [
    {
      text: `Status        : ${
        !status.authenticated
          ? "Not logged in"
          : status.isExpired
            ? "Expired (will refresh if refresh token is valid)"
            : "✔ Authenticated"
      }`,
      tone: isReady ? "success" : status.authenticated ? "warn" : "danger",
    },
    `Access token  : ${formatExpiry(status.expiresAt)}`,
    `Auto-refresh  : ${
      status.hasRefreshToken
        ? "Enabled (offline_access refresh token saved)"
        : "No refresh token"
    }`,
    `Token file    : ${status.tokenFile}`,
  ];

  if (status.audiences.length > 0) {
    const shortAudiences = status.audiences.map((a) =>
      a.replace(/^https?:\/\/[^/]+\//, "")
    );
    lines.push(`APIs enabled  : ${shortAudiences.join(", ")}`);
  }

  if (preferredChains.length > 0) {
    lines.push(`Store order   : ${preferredChains.join(" -> ")}`);
  }

  return renderBox({ title, lines, borderTone, width, color });
}

function defaultAsk(): {
  ask: (prompt: string) => Promise<string | null>;
  close: () => void;
} {
  const rl = readline.createInterface({
    input: processInput,
    output: processOutput,
  });

  return {
    async ask(prompt: string): Promise<string | null> {
      try {
        return await rl.question(prompt);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === "ABORT_ERR" || code === "ERR_USE_AFTER_CLOSE") {
          return null;
        }
        throw err;
      }
    },
    close() {
      rl.close();
    },
  };
}

function buildRecoveryHint(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("login_verifier") || lower.includes("already been used")) {
    return "That MitID login_verifier expired or was already used (usually happens after ~1-2 min). Type 'r' to start a fresh login and open the Step 3 URL immediately after MitID.";
  }
  if (lower.includes("state mismatch")) {
    return "That URL came from an older login attempt. Either paste the URL from your active tab or type 'r' to start fresh.";
  }
  if (lower.includes("pending login expired")) {
    return "This login session timed out (>15 min). Type 'r' to generate a fresh Authorization URL.";
  }
  if (lower.includes("could not parse") || lower.includes("missing authorization")) {
    return "Copy the complete URL from Firefox's address bar (for example https://idp.coopdk.lobyco.net/... or https://mobile-app/auth-redirect?code=...). Type 'r' to restart or 'q' to quit.";
  }
  return "Paste a valid redirect URL, type 'r' to start a fresh login, or 'q' to quit.";
}

export async function runLoginTui(
  options: LoginTuiOptions
): Promise<LoginTuiResult> {
  const color =
    options.color ??
    (Boolean(processOutput.isTTY) && !process.env.NO_COLOR);
  const width =
    options.width ??
    Math.min(Math.max(processOutput.columns || 78, 60), 84);
  const write = options.write ?? ((text: string) => processOutput.write(text));
  const preferredChains = options.preferredChains ?? [];

  let ownedRl: ReturnType<typeof defaultAsk> | null = null;
  const ask =
    options.ask ??
    (() => {
      ownedRl = defaultAsk();
      return ownedRl.ask;
    })();

  const println = (text = "") => write(`${text}\n`);

  const bannerLines: BoxLine[] = [
    { text: "COOP Denmark MCP · Interactive Account Login", tone: "cyan" },
    {
      text: "Guides you through COOP + MitID login and saves auto-refreshing tokens.",
      tone: "dim",
    },
  ];
  println("");
  println(renderBox({ lines: bannerLines, borderTone: "cyan", width, color }));

  try {
    const existing = await options.authManager.getStatus();
    if (existing.authenticated) {
      println(
        ansi(
          color,
          "2",
          `ℹ Existing session found (${existing.isExpired ? "expired" : `expires ${formatExpiry(existing.expiresAt)}`}). It stays untouched until new login finishes.`
        )
      );
    }

    let currentStep: TuiStep = 1;

    const beginFreshSession = async () => {
      println("");
      println(ansi(color, "2", "Fetching COOP OAuth configuration..."));
      await options.authManager.startLogin().then((start) => {
        currentStep = 1;
        println("");
        println(renderStepper(1, color));
        println("");
        println(
          renderBox({
            title: "Step 1 of 3 · Sign in with your COOP email or phone",
            borderTone: "cyan",
            width,
            color,
            lines: [
              "1. Copy the Authorization URL below and open it in your browser.",
              {
                text: "   ! Keep browser DevTools (F12) CLOSED — MitID pauses if DevTools is open.",
                tone: "warn",
              },
              "2. Enter your COOP email / phone number and continue.",
              {
                text: "   ! STOP at 'Log ind med MitID' — DO NOT click 'Fortsæt'.",
                tone: "warn",
              },
              "3. Copy the full address-bar URL and paste it below.",
              {
                text: "   (If COOP skips MitID and lands directly on mobile-app/auth-redirect, paste that URL instead.)",
                tone: "dim",
              },
            ],
          })
        );
        println("");
        println(renderUrlBlock("Authorization URL (Step 1)", start.authorizationUrl, width, color));
      });
    };

    await beginFreshSession();

    while (true) {
      const promptLabel =
        currentStep === 1
          ? "Step 1 › Paste 'mit-id' or 'auth-redirect' URL ('r' restart, 'q' quit):\n> "
          : currentStep === 2
            ? "Step 2 › Paste 'deep-link-confirmation' or 'auth-redirect' URL ('r' restart, 'q' quit):\n> "
            : "Step 3 › Paste final 'https://mobile-app/auth-redirect?code=...' URL ('r' restart, 'q' quit):\n> ";

      const raw = await ask(ansi(color, "1;36", promptLabel));
      if (raw === null) {
        println("\n" + ansi(color, "33", "Login cancelled. Existing tokens unchanged."));
        return { cancelled: true };
      }

      const trimmed = raw.trim();
      const cmd = trimmed.toLowerCase();

      if (!trimmed) {
        println(ansi(color, "2", "Nothing pasted yet — paste the browser URL, 'r' to restart, or 'q' to quit."));
        continue;
      }

      if (cmd === "q" || cmd === "quit" || cmd === "exit") {
        println(ansi(color, "33", "Login cancelled. Existing tokens unchanged."));
        return { cancelled: true };
      }

      if (cmd === "r" || cmd === "restart") {
        println(ansi(color, "36", "\nStarting a fresh COOP login session..."));
        await beginFreshSession();
        continue;
      }

      if (cmd.includes("medlem.coop.dk/coop-app")) {
        println("");
        println(
          renderBox({
            title: "Wrong Turn · Browser hit COOP's app-download fallback",
            borderTone: "yellow",
            width,
            color,
            lines: [
              "That page appears when clicking 'Fortsæt' or 'Fortsæt til Coop appen' in a desktop browser.",
              "",
              "How to recover:",
              "• Press your browser's Back button (1 or 2 times) until the address bar shows 'idp.coopdk.lobyco.net/ui/login/...', copy that URL without clicking the button, and paste it here.",
              "• Or type 'r' below to start a fresh login session.",
            ],
          })
        );
        println("");
        continue;
      }

      const mitIdStep = unwrapCoopMitIdAppLink(trimmed);
      if (mitIdStep) {
        if (mitIdStep.kind === "mitid_launch") {
          currentStep = 2;
          println("");
          println(renderStepper(2, color));
          println("");
          println(
            renderBox({
              title: "Step 2 of 3 · Complete MitID verification",
              borderTone: "cyan",
              width,
              color,
              lines: [
                "1. Open the unwrapped Session URL below in the SAME browser tab.",
                {
                  text: "   ! Keep DevTools (F12) CLOSED so MitID does not pause in the debugger.",
                  tone: "warn",
                },
                "2. Approve the login in your MitID app.",
                {
                  text: "   ! STOP at 'Fortsæt til Coop appen' — DO NOT click that button.",
                  tone: "warn",
                },
                "3. Copy the 'deep-link-confirmation?...' URL from the address bar and paste it here right away.",
              ],
            })
          );
          println("");
          println(
            renderUrlBlock("Unwrapped MitID Session URL (Step 2)", mitIdStep.nextUrl, width, color)
          );
          continue;
        }

        currentStep = 3;
        println("");
        println(renderStepper(3, color));
        println("");
        println(
          renderBox({
            title: "Step 3 of 3 · Final OAuth redirect (open immediately)",
            borderTone: "yellow",
            width,
            color,
            lines: [
              {
                text: "! Act quickly — COOP's login_verifier expires in ~1-2 minutes.",
                tone: "warn",
              },
              "1. Open the unwrapped OAuth URL below in the SAME browser tab right now.",
              "2. Your browser will land on https://mobile-app/auth-redirect?code=... and show a 'can't reach this page' error — that is expected!",
              "3. Copy that full https://mobile-app/auth-redirect?code=... URL from the address bar and paste it here.",
            ],
          })
        );
        println("");
        println(
          renderUrlBlock("Unwrapped OAuth Return URL (Step 3)", mitIdStep.nextUrl, width, color)
        );
        continue;
      }

      println(ansi(color, "2", "\nExchanging authorization code for COOP tokens..."));
      try {
        const status = await options.authManager.completeLogin(trimmed);
        println("");
        println(renderStepper(4, color));
        println("");
        println(renderStatusCard(status, preferredChains, width, color));
        println("");
        println(
          ansi(
            color,
            "32",
            "All set! You can now ask Claude for your COOP discounts."
          )
        );
        return { cancelled: false, status };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        println("");
        println(
          renderBox({
            title: "Login Step Failed",
            borderTone: "red",
            width,
            color,
            lines: [
              { text: message, tone: "danger" },
              "",
              buildRecoveryHint(message),
            ],
          })
        );
        println("");
      }
    }
  } finally {
    ownedRl?.close();
  }
}
