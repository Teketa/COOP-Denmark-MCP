import assert from "node:assert/strict";
import test from "node:test";
import type { AuthStatusResult, LoginStartResult } from "../src/auth.js";
import {
  formatExpiry,
  renderBox,
  renderStatusCard,
  renderStepper,
  runLoginTui,
  stripAnsi,
  type LoginTuiAuth,
} from "../src/login-tui.js";

function makeStatus(overrides: Partial<AuthStatusResult> = {}): AuthStatusResult {
  return {
    authenticated: false,
    expiresAt: null,
    isExpired: true,
    hasRefreshToken: false,
    tokenFile: "/data/tokens.json",
    scopes: [],
    audiences: [],
    hasPendingLogin: false,
    ...overrides,
  };
}

function makeStart(index = 1): LoginStartResult {
  return {
    authorizationUrl: `https://auth.coopdk.lobyco.net/oauth2/auth?state=st_${index}&client_id=mobile-app`,
    redirectUri: "https://mobile-app/auth-redirect",
    availableRedirectUris: ["https://mobile-app/auth-redirect"],
    state: `st_${index}`,
    scopes: ["offline_access", "openid", "legacy-low-security"],
    audiences: [
      "https://api.coopdk.lobyco.net/promotion",
      "https://api.coopdk.lobyco.net/store",
    ],
    instructions: "mock instructions",
  };
}

test("renderBox aligns all borders to exact width and renderStepper marks completed/active steps", () => {
  const box = renderBox({
    title: "Test Box",
    width: 60,
    color: false,
    lines: [
      "Short line",
      {
        text: "A much longer line that should wrap cleanly onto the next line without breaking the right border alignment.",
        tone: "warn",
      },
    ],
  });
  for (const line of box.split("\n")) {
    assert.equal(line.length, 60, `Expected length 60 for line: ${line}`);
  }

  const stepper = stripAnsi(renderStepper(3, true));
  assert.match(stepper, /✔ 1\. Email\/Phone/);
  assert.match(stepper, /✔ 2\. MitID/);
  assert.match(stepper, /● 3\. Finish OAuth/);
  assert.match(stepper, /○ 4\. Done/);

  const expText = formatExpiry(
    "2026-12-16T10:00:00.000Z",
    Date.parse("2026-12-09T10:00:00.000Z")
  );
  assert.equal(expText, "2026-12-16 10:00 UTC (in 7 days)");

  const card = renderStatusCard(
    makeStatus({
      authenticated: true,
      isExpired: false,
      hasRefreshToken: true,
      expiresAt: "2026-12-16T10:00:00.000Z",
      audiences: ["https://api.coopdk.lobyco.net/promotion"],
    }),
    ["SuperBrugsen", "365discount"],
    72,
    false
  );
  assert.match(card, /COOP Account Connected/);
  assert.match(card, /SuperBrugsen -> 365discount/);
});

test("runLoginTui walks through 4-step MitID flow with copy-safe URL blocks", async () => {
  const completedWith: string[] = [];
  let startCount = 0;

  const mockAuth: LoginTuiAuth = {
    async getStatus() {
      return makeStatus();
    },
    async startLogin() {
      startCount++;
      return makeStart(startCount);
    },
    async completeLogin(callbackUrlOrCode: string) {
      completedWith.push(callbackUrlOrCode);
      return makeStatus({
        authenticated: true,
        isExpired: false,
        hasRefreshToken: true,
        expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
        scopes: ["offline_access", "openid", "legacy-low-security"],
        audiences: [
          "https://api.coopdk.lobyco.net/promotion",
          "https://api.coopdk.lobyco.net/store",
        ],
      });
    },
  };

  const answers = [
    "https://idp.coopdk.lobyco.net/ui/login/coopdk-login/mit-id?redirect_url=https:%2F%2Fapp.coop.dk%2Fmitid-authentication%3Furl%3Dhttps%253A%252F%252Fidp.coopdk.lobyco.net%252Fapi%252Fweb%252Fv1%252FSession%253Flogin_challenge%253Dabc%25253D",
    "https://idp.coopdk.lobyco.net/ui/login/coopdk-login/deep-link-confirmation?redirect_url=coop-member:%2F%2Fcallback%2Fmitid-result%3FreturnUrl%3Dhttps%253A%252F%252Fauth.coopdk.lobyco.net%252Foauth2%252Fauth%253Fclient_id%253Dmobile-app%2526login_verifier%253Dv123%2526state%253Dst_1",
    "https://mobile-app/auth-redirect?code=ory_ac_ok&state=st_1",
  ];
  const prompts: string[] = [];
  let output = "";

  const result = await runLoginTui({
    authManager: mockAuth,
    preferredChains: ["SuperBrugsen", "365discount"],
    color: false,
    width: 76,
    write: (chunk) => {
      output += chunk;
    },
    ask: async (prompt) => {
      prompts.push(prompt);
      return answers.shift() ?? null;
    },
  });

  assert.equal(result.cancelled, false);
  assert.equal(startCount, 1);
  assert.deepEqual(completedWith, [
    "https://mobile-app/auth-redirect?code=ory_ac_ok&state=st_1",
  ]);
  assert.match(prompts[0], /^Step 1 ›/);
  assert.match(prompts[1], /^Step 2 ›/);
  assert.match(prompts[2], /^Step 3 ›/);

  // Ensure URLs are printed on their own unwrapped line without box borders
  const lines = output.split("\n");
  assert.ok(
    lines.includes(
      "https://idp.coopdk.lobyco.net/api/web/v1/Session?login_challenge=abc%3D"
    )
  );
  assert.ok(
    lines.includes(
      "https://auth.coopdk.lobyco.net/oauth2/auth?client_id=mobile-app&login_verifier=v123&state=st_1"
    )
  );
  assert.match(output, /Step 2 of 3 · Complete MitID verification/);
  assert.match(output, /Step 3 of 3 · Final OAuth redirect/);
  assert.match(output, /COOP Account Connected/);
});

test("runLoginTui recovers from accidental Fortsæt click and supports 'r' restart", async () => {
  let startCount = 0;
  const mockAuth: LoginTuiAuth = {
    async getStatus() {
      return makeStatus();
    },
    async startLogin() {
      startCount++;
      return makeStart(startCount);
    },
    async completeLogin(callbackUrlOrCode: string) {
      assert.match(callbackUrlOrCode, /state=st_2/);
      return makeStatus({
        authenticated: true,
        isExpired: false,
        hasRefreshToken: true,
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      });
    },
  };

  const answers = [
    "https://medlem.coop.dk/coop-app/?cid=deeplink",
    "r",
    "https://mobile-app/auth-redirect?code=direct-code&state=st_2",
  ];
  let output = "";

  const result = await runLoginTui({
    authManager: mockAuth,
    color: false,
    width: 72,
    write: (chunk) => {
      output += chunk;
    },
    ask: async () => answers.shift() ?? null,
  });

  assert.equal(result.cancelled, false);
  assert.equal(startCount, 2);
  assert.match(output, /Browser hit COOP's app-download fallback/);
  assert.match(output, /Starting a fresh COOP login session/);
  assert.match(output, /state=st_2/);
  assert.match(output, /COOP Account Connected/);
});

test("runLoginTui handles expired login_verifier error gracefully and exits cleanly on 'q'", async () => {
  const mockAuth: LoginTuiAuth = {
    async getStatus() {
      return makeStatus({
        authenticated: true,
        isExpired: false,
        hasRefreshToken: true,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
    },
    async startLogin() {
      return makeStart(1);
    },
    async completeLogin() {
      throw new Error(
        "COOP login failed (access_denied): The login verifier has already been used, has not been granted, or is invalid."
      );
    },
  };

  const answers = [
    "https://mobile-app/auth-redirect?error=access_denied",
    "q",
  ];
  let output = "";

  const result = await runLoginTui({
    authManager: mockAuth,
    color: false,
    width: 72,
    write: (chunk) => {
      output += chunk;
    },
    ask: async () => answers.shift() ?? null,
  });

  assert.deepEqual(result, { cancelled: true });
  assert.match(output, /Existing session found/);
  assert.match(output, /Login Step Failed/);
  assert.match(output, /Type 'r' to start a fresh login/);
  assert.match(output, /Login cancelled\. Existing tokens unchanged\./);
});
