/**
 * The small pages a person sees while connecting the server from Claude or
 * ChatGPT (sign in, choose a company, allow access), and the page where an
 * invited person joins a company. They are plain HTML
 * with a little script that calls Better Auth's own endpoints under /api/auth.
 *
 * Better Auth sends people here with a signed copy of the OAuth request in the
 * query string. Each page passes it back as `oauth_query`, and Better Auth
 * checks the signature before continuing, so nobody can change the request
 * (its client, redirect or scopes) on the way through.
 */

import { SCOPE_DESCRIPTIONS } from "./scopes";

type Page = { title: string; body: string; script: string };

// Shared helper for every page: POST JSON to Better Auth with the signed query,
// then follow the redirect it hands back.
const COMMON_SCRIPT = `
const oauthQuery = location.search.slice(1);
const errorBox = document.getElementById("error");
function showError(message) { errorBox.textContent = message; errorBox.hidden = false; }
async function api(path, body, withQuery) {
  const response = await fetch("/api/auth" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    credentials: "same-origin",
    body: body === undefined ? undefined : JSON.stringify(withQuery ? { ...body, oauth_query: oauthQuery } : body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Try again.");
  return data;
}
function follow(data, fallback) {
  if (data && data.url) location.href = data.url;
  else showError(fallback);
}
`;

function render(page: Page, nonce: string, demo: boolean): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · Stockroom sales</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: 0.8rem; font-weight: 600; }
  input, select { width: 100%; padding: 0.5rem; box-sizing: border-box; font: inherit; }
  button { margin-top: 1rem; padding: 0.55rem 1rem; font: inherit; cursor: pointer; }
  .secondary { background: none; border: 1px solid currentColor; }
  .company { display: block; width: 100%; text-align: left; }
  #error { color: #c0392b; }
  .muted { opacity: 0.75; font-size: 0.9rem; }
  /* Shown only on a demo deployment (DEMO_MODE). */
  body:not([data-demo="true"]) .demo-only { display: none; }
  fieldset { margin-top: 0.8rem; border: 1px solid currentColor; }
  fieldset label { font-weight: normal; margin-top: 0.3rem; }
  fieldset input { width: auto; }
  /* The demo banner on the consent page: built to be noticed before Allow is
     pressed, not skimmed like the muted text around it. */
  .demo-banner { display: flex; gap: 0.8rem; align-items: flex-start; margin: 0 0 1.2rem;
    padding: 0.9rem 1rem; border-radius: 0.6rem; border: 2px solid #d97706;
    background: #fef3c7; color: #78350f; box-shadow: 0 6px 18px rgba(217, 119, 6, 0.25);
    animation: demo-pop 0.45s ease-out, demo-glow 1.6s ease-in-out 0.45s 2; }
  .demo-banner[hidden] { display: none; }
  .demo-banner .icon { font-size: 1.8rem; line-height: 1; }
  .demo-banner .tag { display: inline-block; font-size: 0.7rem; font-weight: 700; letter-spacing: 0.08em;
    text-transform: uppercase; background: #d97706; color: #fff; padding: 0.1rem 0.45rem; border-radius: 999px; }
  .demo-banner .title { display: block; font-size: 1.05rem; font-weight: 700; margin: 0.3rem 0 0.2rem; }
  .demo-banner .company-name { font-size: 1.15rem; font-weight: 800; word-break: break-all; }
  .demo-banner p { margin: 0.25rem 0 0; font-size: 0.9rem; }
  @media (prefers-color-scheme: dark) {
    .demo-banner { background: #451a03; color: #fde68a; border-color: #f59e0b; box-shadow: 0 6px 18px rgba(245, 158, 11, 0.3); }
  }
  @keyframes demo-pop { from { opacity: 0; transform: translateY(-8px) scale(0.97); } to { opacity: 1; transform: none; } }
  @keyframes demo-glow { 50% { box-shadow: 0 0 0 6px rgba(217, 119, 6, 0.35); } }
  @media (prefers-reduced-motion: reduce) { .demo-banner { animation: none; } }
</style>
</head>
<body data-demo="${demo ? "true" : "false"}">
<h1>${page.title}</h1>
<p id="error" role="alert" hidden></p>
${page.body}
<script nonce="${nonce}">${COMMON_SCRIPT}${page.script}</script>
</body>
</html>`;
}

const SIGN_IN: Page = {
  title: "Sign in to Stockroom sales",
  body: `
<div class="demo-banner demo-only" role="note">
  <span class="icon" aria-hidden="true">🎁</span>
  <div>
    <span class="tag">Demo server</span>
    <span class="title">New here? You get your own demo company</span>
    <p>Create an account and your company is set up for you, named after your email, and Claude or ChatGPT will offer to fill it with sample sales data the first time you ask about it. No other company can see it.</p>
  </div>
</div>
<form id="sign-in">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required minlength="10">
  <label for="name" id="name-label" hidden>Your name</label>
  <input id="name" name="name" autocomplete="name" hidden maxlength="80">
  <fieldset id="plan-box" class="demo-only" hidden>
    <legend>Plan for your new company (demo)</legend>
    <label><input type="radio" name="plan" value="shared" checked> Shared: your data in shared tables, kept apart by row-level security</label>
    <label><input type="radio" name="plan" value="enterprise"> Enterprise: your data in its own database</label>
  </fieldset>
  <button type="submit" id="submit">Sign in</button>
  <button type="button" class="secondary" id="toggle">Create an account instead</button>
</form>
<p class="muted">A new account gets its own company, with you as its admin.</p>
<p class="muted">Does your company sign in with its own accounts (Okta, Entra ID…)? Type your work email above, then:</p>
<button type="button" class="secondary" id="sso">Sign in with your company account (SSO)</button>`,
  script: `
let creating = false;
const form = document.getElementById("sign-in");
document.getElementById("toggle").addEventListener("click", () => {
  creating = !creating;
  for (const id of ["name", "name-label", "plan-box"]) document.getElementById(id).hidden = !creating;
  document.getElementById("name").required = creating;
  document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
  document.getElementById("toggle").textContent = creating ? "I already have an account" : "Create an account instead";
});
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(form));
  const demo = document.body.dataset.demo === "true";
  try {
    const data = creating
      ? await api("/sign-up/email", { email: fields.email, password: fields.password, name: fields.name, ...(demo ? { demoPlan: fields.plan } : {}) }, true)
      : await api("/sign-in/email", { email: fields.email, password: fields.password }, true);
    follow(data, "You are signed in. Go back to Claude or ChatGPT and connect the server from there.");
  } catch (error) { showError(error.message); }
});
// Single sign-on: Better Auth finds the identity provider linked to the email's
// domain, sends the person there, and brings them back to the same OAuth
// request (authorize, then choose company and consent as usual).
document.getElementById("sso").addEventListener("click", async () => {
  const email = document.getElementById("email").value.trim();
  if (!email) { showError("Type your work email first."); return; }
  try {
    const callbackURL = oauthQuery ? "/api/auth/oauth2/authorize?" + oauthQuery : "/";
    follow(await api("/sign-in/sso", { email, callbackURL }), "Your company's sign-in page could not be opened.");
  } catch (error) { showError(error.message); }
});
`,
};

// Where a company admin links their company's own identity provider (OIDC).
// Better Auth's /sso/register checks they are an admin of that company and
// that the provider's origin is one the operator approved (SSO_IDP_ORIGINS).
const SSO_SETUP: Page = {
  title: "Company single sign-on",
  body: `
<div id="sign-in-box" hidden>
  <p>Sign in as an admin of the company first.</p>
  <form id="sign-in">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required minlength="10">
    <button type="submit">Sign in</button>
  </form>
</div>
<form id="setup" hidden>
  <p class="muted">Staff who sign in through this provider join the company as members. Register this server in your identity provider first, with the redirect URI below.</p>
  <label for="company">Company</label>
  <select id="company" name="company" required></select>
  <label for="providerId">Short name for the provider (letters, digits, -)</label>
  <input id="providerId" name="providerId" required pattern="[a-z0-9-]{3,40}" placeholder="acme-okta">
  <p class="muted">Redirect URI to register in your identity provider: <code id="callback"></code></p>
  <label for="issuer">Issuer URL</label>
  <input id="issuer" name="issuer" type="url" required placeholder="https://dev-123.okta.com/oauth2/default">
  <label for="domain">Staff email domain</label>
  <input id="domain" name="domain" required placeholder="acme.com">
  <label for="clientId">Client ID</label>
  <input id="clientId" name="clientId" required autocomplete="off">
  <label for="clientSecret">Client secret</label>
  <input id="clientSecret" name="clientSecret" type="password" required autocomplete="off">
  <button type="submit">Link identity provider</button>
</form>
<p id="done" hidden></p>`,
  script: `
const show = (id, visible) => { document.getElementById(id).hidden = !visible; };
const providerInput = document.getElementById("providerId");
const updateCallback = () => {
  document.getElementById("callback").textContent = location.origin + "/api/auth/sso/callback/" + (providerInput.value || "<short-name>");
};
providerInput.addEventListener("input", updateCallback);
async function loadSetup() {
  show("sign-in-box", false);
  const companies = await api("/organization/list");
  const select = document.getElementById("company");
  select.textContent = "";
  for (const company of companies) {
    const option = document.createElement("option");
    option.value = company.id;
    option.textContent = company.name; // textContent: names can't inject HTML
    select.append(option);
  }
  updateCallback();
  show("setup", true);
}
document.getElementById("sign-in").addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(event.target));
  try { await api("/sign-in/email", { email: fields.email, password: fields.password }); await loadSetup(); }
  catch (error) { showError(error.message); }
});
document.getElementById("setup").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = Object.fromEntries(new FormData(event.target));
  try {
    await api("/sso/register", {
      providerId: f.providerId,
      issuer: f.issuer,
      domain: f.domain.trim().toLowerCase(),
      organizationId: f.company,
      oidcConfig: { clientId: f.clientId, clientSecret: f.clientSecret, scopes: ["openid", "email", "profile"] },
    });
    show("setup", false);
    const done = document.getElementById("done");
    done.textContent = "Linked. Staff with @" + f.domain + " emails can now choose 'Sign in with your company account' when they connect the server.";
    show("done", true);
  } catch (error) { showError(error.message); }
});
(async () => {
  const session = await api("/get-session").catch(() => null);
  if (session && session.user) { try { await loadSetup(); } catch (error) { showError(error.message); } }
  else show("sign-in-box", true);
})();
`,
};

const CHOOSE_COMPANY: Page = {
  title: "Choose a company",
  body: `
<p>You belong to more than one company. Claude or ChatGPT will work with the sales data of the company you pick.</p>
<div id="companies"><p class="muted">Loading your companies…</p></div>`,
  script: `
(async () => {
  const box = document.getElementById("companies");
  try {
    const companies = await api("/organization/list");
    box.textContent = "";
    if (!companies.length) { showError("You don't belong to any company yet."); return; }
    for (const company of companies) {
      const button = document.createElement("button");
      button.className = "company";
      button.textContent = company.name; // textContent, so a company name can't inject HTML
      button.addEventListener("click", async () => {
        try {
          await api("/organization/set-active", { organizationId: company.id });
          follow(await api("/oauth2/continue", { postLogin: true }, true), "Go back to Claude or ChatGPT and connect again.");
        } catch (error) { showError(error.message); }
      });
      box.append(button);
    }
  } catch (error) { showError(error.message); }
})();
`,
};

const CONSENT: Page = {
  title: "Allow access?",
  body: `
<div class="demo-banner demo-only" id="demo-company" role="status" aria-live="polite" hidden>
  <span class="icon" aria-hidden="true">🎁</span>
  <div>
    <span class="tag">Demo server</span>
    <span class="title" id="demo-company-title">Your demo company is ready</span>
    <span class="company-name" id="demo-company-name"></span>
    <p id="demo-company-text">It starts empty. Ask about your sales and you will be offered sample data (orders, customers, products and policies) to try it with. No other company can see it.</p>
  </div>
</div>
<p><strong id="client">An app</strong> wants to use Stockroom sales as you, in the company you chose.</p>
<p class="muted">It will be able to read your company's sales data there and record new orders for it. It can't see or change any other company.</p>
<p class="muted">After you allow it, you go back to <strong id="redirect">the app</strong>. If that isn't the app you were connecting, press Deny.</p>
<p class="muted">It asks to:</p>
<ul id="scopes" class="muted"></ul>
<button id="allow">Allow</button>
<button id="deny" class="secondary">Deny</button>`,
  script: `
const params = new URLSearchParams(location.search);
// Each requested scope in plain words (src/scopes.ts). textContent only: the
// scope string comes from the URL, which anyone can write.
const SCOPE_WORDS = ${JSON.stringify(SCOPE_DESCRIPTIONS)};
const scopeList = document.getElementById("scopes");
for (const scope of (params.get("scope") || "").split(" ").filter((s) => s in SCOPE_WORDS)) {
  const li = document.createElement("li");
  li.textContent = SCOPE_WORDS[scope];
  scopeList.appendChild(li);
}
if (!scopeList.children.length) {
  const li = document.createElement("li");
  li.textContent = "sign you in (no access to sales data)";
  scopeList.appendChild(li);
}
// Anyone can register a client and call it anything, so show where the code
// will really go: the redirect's host name is the part a person can check.
try { document.getElementById("redirect").textContent = new URL(params.get("redirect_uri") || "").host; } catch {}
api("/oauth2/public-client?client_id=" + encodeURIComponent(params.get("client_id") || ""))
  .then((client) => { if (client.client_name) document.getElementById("client").textContent = client.client_name; })
  .catch(() => {});
// On a demo server, say which company this connection is for and that new
// companies come with sample data, so a first-time visitor knows what they'll see.
if (document.body.dataset.demo === "true") {
  (async () => {
    try {
      const session = await api("/get-session");
      const companies = await api("/organization/list");
      const active = companies.find((c) => c.id === session?.session?.activeOrganizationId) || (companies.length === 1 ? companies[0] : null);
      // textContent, never innerHTML: the company name is typed by a user.
      document.getElementById("demo-company-name").textContent = active ? active.name : "";
      // The company is created once, at sign-up. Say "created for you" only on
      // that first connection (company under 15 minutes old); on a later sign-in
      // or reconnect, say which existing company this connection is for.
      const fresh = active && Date.now() - new Date(active.createdAt).getTime() < 15 * 60 * 1000;
      if (!fresh) {
        document.getElementById("demo-company-title").textContent = "Connecting to your demo company";
        document.getElementById("demo-company-text").textContent =
          "Your existing company and its data, unchanged: nothing new is created when you sign in again. It is test data only, and no other company can see it.";
      }
      document.getElementById("demo-company").hidden = false;
    } catch {}
  })();
}
async function decide(accept) {
  try { follow(await api("/oauth2/consent", { accept }, true), "Go back to Claude or ChatGPT."); }
  catch (error) { showError(error.message); }
}
document.getElementById("allow").addEventListener("click", () => decide(true));
document.getElementById("deny").addEventListener("click", () => decide(false));
`,
};

// Where an invited person accepts. invite_member hands the admin a link to
// /accept-invitation?id=<invitation id>; the admin passes it on (this server
// sends no email). Better Auth's endpoints do the checks: the invitation must
// be pending, addressed to the signed-in user's email, and that email must be
// verified (requireEmailVerificationOnInvitation in auth.ts).
const ACCEPT_INVITATION: Page = {
  title: "Join a company",
  body: `
<div id="sign-in-box" hidden>
  <p>Sign in with the email address the invitation was sent to.</p>
  <form id="sign-in">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required minlength="10">
    <label for="name" id="name-label" hidden>Your name</label>
    <input id="name" name="name" autocomplete="name" hidden maxlength="80">
    <button type="submit" id="submit">Sign in</button>
    <button type="button" class="secondary" id="toggle">Create an account instead</button>
  </form>
</div>
<div id="invitation" hidden>
  <p><strong id="inviter">An admin</strong> invited you to join <strong id="company">a company</strong> as <strong id="role">a member</strong>.</p>
  <button id="accept">Accept and join</button>
</div>
<p id="done" hidden></p>`,
  script: `
const invitationId = new URLSearchParams(location.search).get("id") || "";
const show = (id, visible) => { document.getElementById(id).hidden = !visible; };
async function loadInvitation() {
  show("sign-in-box", false);
  try {
    const invitation = await api("/organization/get-invitation?id=" + encodeURIComponent(invitationId));
    // textContent everywhere, so names from the database can't inject HTML.
    document.getElementById("company").textContent = invitation.organizationName || "a company";
    document.getElementById("role").textContent = invitation.role || "member";
    document.getElementById("inviter").textContent = invitation.inviterEmail || "An admin";
    show("invitation", true);
  } catch (error) { showError(error.message); }
}
document.getElementById("accept").addEventListener("click", async () => {
  try {
    await api("/organization/accept-invitation", { invitationId });
    show("invitation", false);
    const done = document.getElementById("done");
    done.textContent = "You have joined " + document.getElementById("company").textContent +
      ". To work in it from Claude or ChatGPT, reconnect the Stockroom server there and choose this company when you sign in.";
    show("done", true);
  } catch (error) { showError(error.message); }
});
let creating = false;
const form = document.getElementById("sign-in");
document.getElementById("toggle").addEventListener("click", () => {
  creating = !creating;
  for (const id of ["name", "name-label"]) document.getElementById(id).hidden = !creating;
  document.getElementById("name").required = creating;
  document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
  document.getElementById("toggle").textContent = creating ? "I already have an account" : "Create an account instead";
});
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(form));
  try {
    if (creating) await api("/sign-up/email", { email: fields.email, password: fields.password, name: fields.name });
    else await api("/sign-in/email", { email: fields.email, password: fields.password });
    await loadInvitation();
  } catch (error) { showError(error.message); }
});
(async () => {
  if (!invitationId) { showError("This link has no invitation in it. Ask the admin who invited you for the link again."); return; }
  const session = await api("/get-session").catch(() => null);
  if (session && session.user) await loadInvitation();
  else show("sign-in-box", true);
})();
`,
};

const PAGES_BY_PATH: Record<string, Page> = {
  "/accept-invitation": ACCEPT_INVITATION,
  "/sso-setup": SSO_SETUP,
  "/sign-in": SIGN_IN,
  "/choose-company": CHOOSE_COMPANY,
  "/consent": CONSENT,
};

/** Serves a page, or returns null when the path isn't one of ours. */
export function servePage(pathname: string, { demo = false }: { demo?: boolean } = {}): Response | null {
  const page = PAGES_BY_PATH[pathname];
  if (!page) return null;
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return new Response(render(page, nonce, demo), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Only our own script runs; the page can only talk to this Worker; and no
      // other site can frame it (which stops clickjacking on the Allow button).
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}
