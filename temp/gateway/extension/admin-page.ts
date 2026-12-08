import { ADMIN_SCRIPT } from './admin-script';
import { PRESENCE_SCRIPT } from './presence-script';

/**
 * Hidden gateway admin page, served at `/admin` to administrators only.
 *
 * It edits the provider registry of the LLM Gateway (provider URLs, the name of
 * the key variable, the mapping from a public model id to a provider model).
 * The page never sees a key value: keys live in the gateway environment, and
 * the page only learns whether each variable is set.
 *
 * The nonce is the only way a script or style runs here (see the CSP the route
 * sends), so nothing injected into a configuration value can execute.
 */
export function adminPage(nonce: string): string {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Medoed IDE - LLM gateway</title>
<style nonce="${nonce}">
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#141414;color:#d4d4d4}
main{max-width:860px;margin:0 auto;padding:40px 20px 64px}
h1{font-size:20px;font-weight:600;color:#fff;margin:0 0 4px}
a{color:#8fb0ff;font-size:13px}
.sub{color:#8a8a8a;font-size:13px;margin-bottom:24px}
.card{border:1px solid #2b2b2b;border-radius:8px;padding:20px;margin-bottom:16px;background:#1b1b1b}
.card h2{font-size:15px;font-weight:600;color:#fff;margin:0 0 6px}
.card p{font-size:13px;color:#9a9a9a;margin:0 0 14px;line-height:1.5}
.item{border:1px solid #2b2b2b;border-radius:6px;padding:12px;margin-bottom:10px;background:#161616}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 12px}
label{display:block;font-size:12px;color:#9a9a9a;margin:8px 0 4px}
input,select,textarea{width:100%;padding:8px 10px;border-radius:4px;border:1px solid #3a3a3a;background:#101010;color:#e6e6e6;font-size:13px;font-family:inherit}
input[type=checkbox]{width:auto;padding:0;margin:0;accent-color:#4a7dff}
input:focus,select:focus,textarea:focus{outline:1px solid #4a7dff;border-color:#4a7dff}
.check-line{display:inline-flex;align-items:center;gap:8px;font-size:13px;color:#e6e6e6;cursor:pointer;margin:4px 12px 4px 0}
.chips{display:flex;flex-wrap:wrap;gap:6px 14px;padding:8px 10px;border:1px solid #2b2b2b;border-radius:6px;background:#131313;margin-top:4px}
button{padding:9px 16px;border-radius:4px;border:1px solid #4a7dff;background:#2c5bd6;color:#fff;font-size:13px;cursor:pointer}
button.secondary{background:transparent;border-color:#3a3a3a;color:#cfcfcf}
button:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px}
.msg{font-size:13px;margin-top:12px;min-height:18px}
.err{color:#ff8a8a}
.ok{color:#7ee08a}
.hint{font-size:12px;color:#7a7a7a}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.badge{display:inline-block;padding:1px 7px;border-radius:3px;font-size:11px;font-weight:600}
.badge.ok{background:#173a1f}
.badge.err{background:#401a1a}
.line{font-size:12px;margin-top:4px;line-height:1.45}
.labels{margin-top:10px;border:1px solid #2b2b2b;border-radius:6px;background:#131313;overflow:hidden}
.label-row{display:flex;align-items:center;gap:8px;padding:6px 10px;border-top:1px solid #242424;font-size:13px}
.label-row:first-child{border-top:0}
.label-row input,.label-row select{flex:1;width:auto;padding:5px 8px;font-size:12px}
.label-name{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#e6e6e6;white-space:nowrap}
.label-empty{color:#7a7a7a;font-style:italic}
.label-arrow{color:#5c5c5c}
.label-model{flex:1;color:#9a9a9a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.labels-empty{padding:8px 10px;font-size:12px;color:#7a7a7a}
.model-table{display:grid;grid-template-columns:max-content minmax(0,1fr) 28px auto;align-items:center;border:1px solid #2b2b2b;border-radius:6px;background:#131313;overflow:hidden}
.model-table .model-row{display:contents}
.model-table .model-row>*{border-top:1px solid #242424;padding:7px 10px;min-width:0}
.model-table .model-row:first-child>*{border-top:0}
.model-table .name{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#e6e6e6;white-space:nowrap}
.model-table .meta{color:#9a9a9a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.model-table input[type=checkbox]{width:auto;padding:0;margin:0;justify-self:center}
.model-table .model-row button{width:auto;padding:4px 10px}
.model-table .item,.model-table .labels-empty{grid-column:1 / -1}
button.icon{padding:3px 7px;background:transparent;border-color:transparent;color:#8a8a8a;font-size:13px;line-height:1}
nav.menu{display:flex;gap:4px;margin:0 0 20px;border-bottom:1px solid #2b2b2b}
nav.menu a{font-size:14px;padding:8px 16px;color:#9a9a9a;text-decoration:none;border-bottom:2px solid transparent;margin-bottom:-1px}
nav.menu a.active{color:#fff;border-bottom-color:#4a7dff}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{text-align:left;padding:6px 8px;border-top:1px solid #242424}
th{color:#8a8a8a;font-weight:500;border-top:0}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
button.icon:hover{border-color:#3a3a3a;background:#242424;color:#fff}
</style></head>
<body><main>
<div class="top">
  <div>
    <h1>LLM gateway</h1>
    <div class="sub" id="updated">Loading...</div>
  </div>
  <a href="/">Back to start page</a>
</div>
<nav class="menu">
  <a href="#router" id="nav-router">Router</a>
  <a href="#models" id="nav-models">Models</a>
  <a href="#price" id="nav-price">Price</a>
  <a href="#finance" id="nav-finance">Finance</a>
  <a href="#users" id="nav-users">Users</a>
  <a href="#support" id="nav-support">Support</a>
  <a href="#blog" id="nav-blog">Blog</a>
  <a href="#settings" id="nav-settings">Settings</a>
  </nav>
<div id="view-router">
<div class="card">
  <h2>Providers</h2>
  <p>An OpenAI-compatible endpoint plus the NAME of the variable that holds its key. The key itself goes into
  <code>~/.config/medoed/gateway.env</code> on the server; it is never typed or shown here.</p>
  <div id="providers"></div>
  <div class="row">
    <button class="secondary" type="button" id="add-provider">Add provider</button>
    <button class="secondary" type="button" id="add-openrouter">Preset: OpenRouter</button>
    <button class="secondary" type="button" id="add-yandex">Preset: Yandex AI Studio</button>
  </div>
</div>
<div class="card">
  <h2>Usage Footer &amp; Limits</h2>
  <p>Appends a single usage line (<code>role &middot; model &middot; in X &middot; out Y &middot; $Z</code>) to assistant
  replies in the IDE chat and automatically strips it from conversation history before the next turn. RUB model prices
  are converted to USD using the exchange rate in Finance.</p>
  <div id="billing"></div>
</div>
<div class="card">
  <h2>Classifier (AI Router)</h2>
  <p>The classifier is not a model and is not added under Models: name it by a provider and either a
  Yandex <code>cls://&lt;folder&gt;/&lt;model&gt;</code> URI or an OpenRouter Decisions model id such as
  <code>perplexity/pplx-decider-flash-v1.2</code>. A <code>cls://</code> URI calls the Yandex classification API: a
  fine-tuned model at <code>/foundationModels/v1/textClassification</code>, a prompt-based YandexGPT classifier (a
  task description is filled in) at <code>/foundationModels/v1/fewShotTextClassification</code>, on the Base URL host
  unless the provider has its own Classification URL. An OpenRouter id calls
  <code>POST /api/alpha/decisions</code> on that provider's host: the labels below are the choice options, and the
  task description is the instruction. Request the model id <code>auto</code> and the label it returns picks one of
  the approved models under Models; an explicit model id never calls it. Unknown labels and low confidence return an error.
  "Classify" uses the saved configuration.</p>
  <div id="classifier"></div>
</div>
<div class="card">
  <h2>Connectivity check</h2>
  <p>Checks the SAVED configuration, so save first. For every provider it tests the host (DNS, TLS) without sending the
  key and whether the key variable is set; for every model and the classifier it sends one tiny real request. A failure
  shows where it broke: key, network, TLS, the HTTP status with a fragment of the provider answer, or the reply shape.
  The classifier uses the sample text from the Classifier section when it is filled in.</p>
  <div class="row">
    <button type="button" id="check-all">Check everything</button>
    <span class="hint" id="check-state"></span>
  </div>
  <div id="check-results"></div>
</div>
<div class="hint" id="info"></div>
</div>
<div id="view-models" hidden>
<div class="card">
  <h2>Models</h2>
  <p>The public id is what the IDE asks for; the provider model is what is sent upstream (for example
  <code>openai/gpt-4o-mini</code>). The IDE agents use the id <code>medoed-default</code>, so mapping it
  switches all of them at once. "Active" puts the model in the chat list; an inactive model stays available
  for Smart phases and direct calls. "Test" uses the saved configuration. Save all settings before testing.</p>
  <p>Reasoning effort is added to every request to that model as <code>reasoning_effort</code> unless the IDE sent its
  own. <code>none</code> turns reasoning off for providers that support it (for example DeepSeek on Yandex AI Studio), which
  cuts the cost of output tokens; "Provider default" sends nothing. A provider that does not know the field may reject the request:
  use "Test" after saving.</p>
  <div id="models"></div>
  <div class="row">
    <button class="secondary" type="button" id="add-model">Add model</button>
    <button type="button" id="save">Save all settings</button>
  </div>
  <p>Saving applies all unsaved changes across Router, Models, Price and Finance.</p>
  <div class="msg" id="msg"></div>
  </div>
  <div class="card">
  <h2>Free models</h2>
  <p>Medoed Free in the chat uses the first active model. Token limits apply per user and model; the window starts with the first request and resets after the configured hours. Test uses the saved configuration.</p>
  <div id="free-models"></div>
  <div class="row">
    <button class="secondary" type="button" id="add-free-model">Add model</button>
    <button type="button" id="save-free">Save all settings</button>
  </div>
  <p>Saving applies all unsaved changes across Router, Models, Price and Finance.</p>
  <div class="msg" id="free-msg"></div>
  </div>
  <div class="card">
  <h2>Smart Pipeline (Multi-Model Routing)</h2>
  <p>Splits an agent task into three phases when the IDE requests the model id <code>smart</code>:
  <strong>1. Scout</strong> (cheap model for reading files, search, logs and test output),
  <strong>2. Prep</strong> (middle model that assembles the short packet), and
  <strong>3. Final</strong> (strong model that closes the task). Choose which registered models are exposed to IDE
  users and set the default model for each phase. Click "Save all settings" above to apply changes.</p>
  <div id="smart-pipeline"></div>
  </div>
  </div>
  <div id="view-price" hidden>
<div class="card">
  <h2>Price</h2>
  <p>Prices of the models added under Models. In and Out are USD per 1 million tokens. The IDE fee is a percent
  added on top of that price when a request is charged. Refresh prices fills In and Out from the provider catalog
  and leaves the fee as it is. Save prices stores them; until then charging keeps the previous tariff. When a provider
  reports the dollar cost of one answer, that amount is charged instead.</p>
  <div id="router-fees"></div>
  <div class="hint">Each provider has its own fee, taken when that provider's credits are bought, not on each request. 5.5 makes a $1 token charge $1.06. The IDE fee on a model is applied after its provider's fee. A provider with no such fee stays at 0.</div>
  <div id="prices"></div>
  <div class="row">
    <button class="secondary" type="button" id="refresh-prices">Refresh prices</button>
    <button type="button" id="save-price">Save prices</button>
  </div>
  <p>Saving applies all unsaved changes across Router, Models, Price and Finance.</p>
  <div class="msg" id="price-msg"></div>
</div>
</div>
<div id="view-finance" hidden>
<div class="card">
  <h2>Payment settings</h2>
  <p>The shop ID is stored in gateway settings. The secret key remains in <code>~/.config/medoed/gateway.env</code>
  and is never displayed here. Disabling payments stops new orders but does not stop reconciliation.</p>
  <div id="finance-settings"></div>
  <div class="row"><button type="button" id="save-finance">Save all settings</button></div>
  <p>Saving applies all unsaved changes across Router, Models, Price and Finance.</p>
  <div class="msg" id="finance-msg"></div>
</div>
</div>
<div id="view-settings" hidden>
<div class="card">
  <h2>Application version</h2>
  <p>The version shown on the welcome page of the IDE. Saving writes it to <code>theia-app/package.json</code>;
  the new value appears after the IDE container is restarted (no rebuild needed).</p>
  <div><label for="app-version">Version</label><input id="app-version" placeholder="1.0.0" maxlength="32" autocomplete="off"></div>
  <div class="row"><button type="button" id="save-settings">Save</button></div>
  <div class="msg" id="settings-msg"></div>
</div>
</div>
<div id="view-users" hidden>
<div class="card">
  <h2>Users and balances (USD)</h2>
  <p>Online means a signed-in browser page or IDE has sent a signal within the last 2 minutes.</p>
  <p>Prepaid balance per user. AI chat is blocked for a user whose balance (minus the amount held by running requests)
  is zero or below; the editor, files, terminal and Git keep working. Every request that reached the provider is
  charged, including cancelled and interrupted ones. A negative amount is an adjustment. Top-ups are applied
  immediately and do not need "Save all settings".</p>
  <div id="balances"></div>
</div>
<div class="card">
  <h2>Balance history</h2>
  <p>Every top-up and deduction made by an administrator: who received it, how much, who made it and when.
  Entries cannot be edited or deleted; a mistake is fixed with a compensating entry.</p>
  <div class="grid">
    <div><label>User</label><select id="hist-user"><option value="">All users</option></select></div>
    <div><label>Administrator</label><select id="hist-actor"><option value="">All administrators</option></select></div>
  </div>
  <div id="history"></div>
  </div>
  </div>
  <div id="view-blog" hidden>
  <div class="card">
  <h2>Blog</h2>
  <p>Generate a draft or write a post yourself. Nothing is published until you click Publish.</p>
  <label for="blog-prompt">Prompt</label><textarea id="blog-prompt" rows="4" maxlength="4000"></textarea>
  <label for="blog-model">Model</label><select id="blog-model"><option value="">Smart Pipeline final (saved settings)</option></select>
  <div class="row"><button type="button" id="blog-generate">Generate draft</button></div>
  <label for="blog-title">Title</label><input id="blog-title" maxlength="160">
  <label for="blog-summary">Summary</label><textarea id="blog-summary" rows="3" maxlength="500"></textarea>
  <label for="blog-body">Text</label><textarea id="blog-body" rows="10" maxlength="12000"></textarea>
  <label for="blog-icon">Icon</label><select id="blog-icon"><option>news</option><option>rocket</option><option>sparkles</option><option>code</option><option>tools</option><option>security</option><option>idea</option><option>community</option></select>
  <div class="row"><button type="button" id="blog-save">Publish</button><button type="button" class="secondary" id="blog-reset">New post</button></div>
  <div class="msg" id="blog-msg"></div>
  </div>
  <div class="card"><h2>Published posts</h2><div id="blog-list"></div><div class="row"><button type="button" class="secondary" id="blog-prev">Previous</button><span id="blog-page"></span><button type="button" class="secondary" id="blog-next">Next</button></div></div>
  </div>
  <div id="view-support" hidden>
  <div class="card">
  <h2>Support</h2>
  <p>Problem reports sent from the IDE (Report Issue), newest first.</p>
  <div id="support-list"><div class="hint">Loading...</div></div>
  </div>
  </div>
  </main>
<script nonce="${nonce}">
${PRESENCE_SCRIPT}
${ADMIN_SCRIPT}
</script>
</body></html>`;
}
