// The two pages a user sees while connecting the server from Claude or
// ChatGPT. Better Auth runs the OAuth flow; these pages only collect the
// user's answer and post it back:
//
//   1. The app opens /api/auth/oauth2/authorize. With no session, Better Auth
//      redirects to /sign-in?...&sig=... (the OAuth request, signed).
//   2. The user signs in or creates an account. The page posts the details
//      with that signed query (oauth_query), and Better Auth answers with the
//      next URL: usually /consent.
//   2b. Someone who belongs to more than one company is sent to
//      /choose-company first. Their choice becomes the session's active
//      company, which goes into the token, and the flow continues to consent.
//   3. The user allows or denies access. Better Auth answers with the app's
//      redirect URL, carrying the authorization code, and the app swaps the
//      code for an access token.
//
// Plain HTML and a small script, so there's nothing to build. The script is
// served as its own file, which lets the pages use a strict content security
// policy (no inline scripts at all).

import { AUTH_BASE_PATH, CHOOSE_COMPANY_PAGE, CONSENT_PAGE, SIGN_IN_PAGE } from "./auth-options";
import { SCOPE_DESCRIPTIONS } from "./scopes";

export const PAGES_SCRIPT = "/auth-pages.js";

const SECURITY_HEADERS = {
  // Scripts only from this origin; no inline scripts, frames or plugins.
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  // frame-ancestors above stops other sites framing the consent page (clickjacking).
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  // Step 16 (R13): browsers must use the Content-Type we send, never guess one.
  "X-Content-Type-Options": "nosniff",
};

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin: 0.8rem 0 0.2rem; }
  input { width: 100%; padding: 0.5rem; box-sizing: border-box; font-size: 1rem; }
  button { margin-top: 1rem; padding: 0.55rem 1rem; font-size: 1rem; cursor: pointer; }
  .secondary { background: none; border: none; color: #0969da; padding: 0; text-decoration: underline; }
  .error { color: #cf222e; min-height: 1.2rem; }
  .muted { color: #59636e; font-size: 0.9rem; word-break: break-all; }
  [hidden] { display: none; }
  @media (prefers-color-scheme: dark) { body { background: #0d1117; color: #e6edf3; } .muted { color: #9198a1; } }
`;

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
<script src="${PAGES_SCRIPT}" defer></script>
</head>
<body>
${body}
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in to Sales data",
    `<main data-page="sign-in">
  <h1 id="heading">Sign in to Sales data</h1>
  <form id="form">
    <div id="name-field" hidden>
      <label for="name">Your name</label>
      <input id="name" name="name" autocomplete="name" maxlength="100">
    </div>
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128">
    <p class="error" id="error" role="alert"></p>
    <button type="submit" id="submit">Sign in</button>
  </form>
  <p><button type="button" class="secondary" id="toggle">New here? Create an account</button></p>
  <p><button type="button" class="secondary" id="sso-toggle">Sign in with your company account (SSO)</button></p>
  <form id="sso-form" hidden>
    <p>If your company has linked its own sign-in, enter your work email and you'll be sent to it.</p>
    <label for="sso-email">Work email</label>
    <input id="sso-email" name="email" type="email" autocomplete="email" required maxlength="254">
    <p class="error" id="sso-error" role="alert"></p>
    <button type="submit">Continue with SSO</button>
  </form>
</main>`,
  );
}

export function chooseCompanyPage(): Response {
  return page(
    "Choose a company",
    `<main data-page="choose-company">
  <h1>Which company do you want to work in?</h1>
  <p>You belong to more than one company. The app will see only the one you choose. To switch later, disconnect and connect again.</p>
  <form id="form">
    <fieldset id="companies"><legend>Your companies</legend></fieldset>
    <p class="error" id="error" role="alert"></p>
    <button type="submit">Continue</button>
  </form>
</main>`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access to your sales data?",
    `<main data-page="consent">
  <h1>Allow access to your sales data?</h1>
  <p><strong id="client-name">An app</strong> wants to use your company's Stockroom sales data for you. It asks to:</p>
  <ul id="scope-list"></ul>
  <p>If you allow it, you'll be sent back to <strong id="redirect-host"></strong>. Only continue if that's the app you're connecting.</p>
  <p class="muted">App ID: <span id="client-id"></span></p>
  <p class="muted">Requested access: <span id="scopes"></span></p>
  <p class="error" id="error" role="alert"></p>
  <button type="button" id="allow">Allow</button>
  <button type="button" id="deny">Deny</button>
</main>`,
  );
}

// Runs in the user's browser. Every value from the URL or the server is put
// on the page with textContent, never as HTML, so it can't inject markup.
const SCRIPT = `
"use strict";
const AUTH = ${JSON.stringify(AUTH_BASE_PATH)};
const SCOPE_TEXT = ${JSON.stringify(SCOPE_DESCRIPTIONS)};
// The signed OAuth request Better Auth put in this page's URL. Sending it back
// tells Better Auth which authorization request to continue.
const oauthQuery = location.search.slice(1);

async function post(path, body) {
  const response = await fetch(AUTH + path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Try again.");
  return data;
}

// Better Auth answers with the next step's URL: one of our pages, or the
// app's redirect URI, which Better Auth has already checked against the URIs
// the app registered. The answer comes from our own origin, so we follow it.
function go(data) {
  if (data && typeof data.url === "string") location.assign(data.url);
  else showError("Signed in, but the app didn't continue. Close this window and connect again.");
}

function showError(message) {
  document.getElementById("error").textContent = message;
}

function signIn() {
  let creating = false;
  const form = document.getElementById("form");
  const toggle = document.getElementById("toggle");
  toggle.addEventListener("click", () => {
    creating = !creating;
    document.getElementById("name-field").hidden = !creating;
    document.getElementById("name").required = creating;
    document.getElementById("heading").textContent = creating ? "Create your Sales data account" : "Sign in to Sales data";
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
    toggle.textContent = creating ? "Already have an account? Sign in" : "New here? Create an account";
    showError("");
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    showError("");
    const email = form.email.value.trim();
    const password = form.password.value;
    try {
      const data = creating
        ? await post("/sign-up/email", { name: form.name.value.trim(), email, password })
        : await post("/sign-in/email", { email, password });
      go(data);
    } catch (error) {
      showError(error.message);
    }
  });
}

// Single sign-on: Better Auth finds the company's identity provider from the
// email's domain and answers with its sign-in URL. After the provider signs
// the user in, Better Auth comes back to /oauth2/authorize with this same
// request, and the connection carries on (company picker if needed, consent).
function signInWithSso() {
  const form = document.getElementById("sso-form");
  document.getElementById("sso-toggle").addEventListener("click", () => {
    form.hidden = !form.hidden;
    document.getElementById("form").hidden = !form.hidden;
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = document.getElementById("sso-error");
    error.textContent = "";
    try {
      const response = await fetch(AUTH + "/sign-in/sso", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: form.email.value.trim(),
          callbackURL: AUTH + "/oauth2/authorize?" + oauthQuery,
          errorCallbackURL: location.pathname + location.search,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || typeof data.url !== "string") {
        throw new Error(data.message || "Your company hasn't set up single sign-on here. Sign in with your password instead.");
      }
      // The identity provider's own sign-in page.
      location.assign(data.url);
    } catch (problem) {
      error.textContent = problem.message;
    }
  });
}

async function consent() {
  const params = new URLSearchParams(location.search);
  const clientId = params.get("client_id") || "";
  document.getElementById("client-id").textContent = clientId;
  const requested = (params.get("scope") || "").split(" ").filter(Boolean);
  document.getElementById("scopes").textContent = requested.join(", ") || "none";
  // Each Stockroom scope in plain words (step 16), so the user knows what
  // they're allowing. The admin scope still needs the admin role.
  const list = document.getElementById("scope-list");
  for (const scope of requested) {
    if (!Object.prototype.hasOwnProperty.call(SCOPE_TEXT, scope)) continue;
    const item = document.createElement("li");
    item.textContent = SCOPE_TEXT[scope];
    list.appendChild(item);
  }
  if (!list.children.length) {
    const item = document.createElement("li");
    item.textContent = "nothing in Stockroom (only who you are)";
    list.appendChild(item);
  }
  // The app chooses its own name, and anyone can register an app called
  // "Claude". Where the code goes can't be faked: Better Auth signed this
  // redirect_uri and checked it against the app's registration. So the page
  // shows that site, as well as the app's ID.
  let redirectHost = "an unknown site";
  try {
    redirectHost = new URL(params.get("redirect_uri") || "").host || redirectHost;
  } catch {}
  document.getElementById("redirect-host").textContent = redirectHost;
  fetch(AUTH + "/oauth2/public-client?client_id=" + encodeURIComponent(clientId), { credentials: "same-origin" })
    .then((response) => (response.ok ? response.json() : null))
    .then((client) => {
      if (client && client.client_name) document.getElementById("client-name").textContent = client.client_name;
    })
    .catch(() => {});

  for (const [id, accept] of [["allow", true], ["deny", false]]) {
    document.getElementById(id).addEventListener("click", async () => {
      showError("");
      try {
        go(await post("/oauth2/consent", { accept }));
      } catch (error) {
        showError(error.message);
      }
    });
  }
}

async function chooseCompany() {
  const form = document.getElementById("form");
  const list = document.getElementById("companies");
  try {
    const [companies, session] = await Promise.all([
      fetch(AUTH + "/organization/list", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : [])),
      fetch(AUTH + "/get-session", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null)),
    ]);
    const active = session && session.session ? session.session.activeOrganizationId : null;
    for (const company of companies) {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "company";
      input.value = company.id;
      input.required = true;
      input.checked = company.id === active;
      input.style.width = "auto";
      label.append(input, " " + company.name);
      list.append(label);
    }
  } catch {
    showError("Couldn't load your companies. Reload the page to try again.");
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    showError("");
    const chosen = form.querySelector("input[name=company]:checked");
    if (!chosen) return showError("Choose a company.");
    try {
      // Better Auth checks the user belongs to it before making it active.
      await post("/organization/set-active", { organizationId: chosen.value });
      go(await post("/oauth2/continue", { postLogin: true }));
    } catch (error) {
      showError(error.message);
    }
  });
}

const current = document.querySelector("main")?.dataset.page;
if (current === "sign-in") {
  signIn();
  signInWithSso();
}
if (current === "choose-company") chooseCompany();
if (current === "consent") consent();
`;

export function pagesScript(): Response {
  return new Response(SCRIPT, {
    // The same security headers as the pages (step 16, R13).
    headers: { "Content-Type": "text/javascript; charset=utf-8", ...SECURITY_HEADERS },
  });
}

// Which page, if any, this path is.
export function servePage(pathname: string, method = "GET"): Response | null {
  const page = [SIGN_IN_PAGE, CHOOSE_COMPANY_PAGE, CONSENT_PAGE, PAGES_SCRIPT].includes(pathname);
  // The pages are only ever read; their forms post to /api/auth. Any other
  // method gets 405 (step 16, R13).
  if (page && method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD", ...SECURITY_HEADERS } });
  }
  if (pathname === SIGN_IN_PAGE) return signInPage();
  if (pathname === CHOOSE_COMPANY_PAGE) return chooseCompanyPage();
  if (pathname === CONSENT_PAGE) return consentPage();
  if (pathname === PAGES_SCRIPT) return pagesScript();
  return null;
}
