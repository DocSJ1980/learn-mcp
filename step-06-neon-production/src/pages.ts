/**
 * The three small pages a person sees while connecting the server from Claude
 * or ChatGPT: sign in, choose a company, and allow access. They are plain HTML
 * with a little script that calls Better Auth's own endpoints under /api/auth.
 *
 * Better Auth sends people here with a signed copy of the OAuth request in the
 * query string. Each page passes it back as `oauth_query`, and Better Auth
 * checks the signature before continuing, so nobody can change the request
 * (its client, redirect or scopes) on the way through.
 */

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

function render(page: Page, nonce: string): string {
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
  input { width: 100%; padding: 0.5rem; box-sizing: border-box; font: inherit; }
  button { margin-top: 1rem; padding: 0.55rem 1rem; font: inherit; cursor: pointer; }
  .secondary { background: none; border: 1px solid currentColor; }
  .company { display: block; width: 100%; text-align: left; }
  #error { color: #c0392b; }
  .muted { opacity: 0.75; font-size: 0.9rem; }
</style>
</head>
<body>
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
<p class="muted">A new account gets its own company, with you as its admin.</p>`,
  script: `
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
    const data = creating
      ? await api("/sign-up/email", { email: fields.email, password: fields.password, name: fields.name }, true)
      : await api("/sign-in/email", { email: fields.email, password: fields.password }, true);
    follow(data, "You are signed in. Go back to Claude or ChatGPT and connect the server from there.");
  } catch (error) { showError(error.message); }
});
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
<p><strong id="client">An app</strong> wants to use Stockroom sales as you, in the company you chose.</p>
<p class="muted">It will be able to read your company's sales data there and record new orders for it. It can't see or change any other company.</p>
<p class="muted">After you allow it, you go back to <strong id="redirect">the app</strong>. If that isn't the app you were connecting, press Deny.</p>
<p class="muted">Requested: <span id="scopes"></span></p>
<button id="allow">Allow</button>
<button id="deny" class="secondary">Deny</button>`,
  script: `
const params = new URLSearchParams(location.search);
document.getElementById("scopes").textContent = params.get("scope") || "basic access";
// Anyone can register a client and call it anything, so show where the code
// will really go: the redirect's host name is the part a person can check.
try { document.getElementById("redirect").textContent = new URL(params.get("redirect_uri") || "").host; } catch {}
api("/oauth2/public-client?client_id=" + encodeURIComponent(params.get("client_id") || ""))
  .then((client) => { if (client.client_name) document.getElementById("client").textContent = client.client_name; })
  .catch(() => {});
async function decide(accept) {
  try { follow(await api("/oauth2/consent", { accept }, true), "Go back to Claude or ChatGPT."); }
  catch (error) { showError(error.message); }
}
document.getElementById("allow").addEventListener("click", () => decide(true));
document.getElementById("deny").addEventListener("click", () => decide(false));
`,
};

const PAGES_BY_PATH: Record<string, Page> = {
  "/sign-in": SIGN_IN,
  "/choose-company": CHOOSE_COMPANY,
  "/consent": CONSENT,
};

/** Serves a page, or returns null when the path isn't one of ours. */
export function servePage(pathname: string): Response | null {
  const page = PAGES_BY_PATH[pathname];
  if (!page) return null;
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return new Response(render(page, nonce), {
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
