/**
 * Client script of the admin page, kept apart from the markup.
 *
 * It builds the form with DOM calls only (no innerHTML): every value it shows
 * comes from the saved configuration and must never be parsed as markup. The
 * source uses String.raw, so the backslash escapes below reach the browser
 * unchanged; it must not contain a backtick or a dollar-brace sequence.
 */
export const ADMIN_SCRIPT = String.raw`
const byId = id => document.getElementById(id);
const PRESETS = {
  openrouter: {
    name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY', authScheme: 'Bearer', headers: '', proxy: ''
  },
  yandex: {
    name: 'yandex', baseUrl: 'https://ai.api.cloud.yandex.net/v1',
    keyEnv: 'YANDEX_API_KEY', authScheme: 'Api-Key', headers: 'OpenAI-Project: <folder id>', proxy: ''
  }
};
let view = { keys: {}, mockModels: [], clientAuthRequired: false };
let providers = [];
let models = [];
let freeModels = [];
const PICKER_ROWS = [
  ['smart', 'Medoed Smart (Scout \u2192 Prep \u2192 Final)'],
  ['smart:scout', 'Medoed Smart: Scout'],
  ['smart:prep', 'Medoed Smart: Prep'],
  ['smart:final', 'Medoed Smart: Final'],
  ['auto', 'Medoed Auto (Classifier)']
];
const PICKER_OFF = { 'smart:scout': true, 'smart:prep': true, 'smart:final': true, auto: true };
const defaultPickerOn = id => !PICKER_OFF[id];
let picker = {};
const PICKER_LEGACY = { 'smart:prep': 'smart:planner', 'smart:final': 'smart:coder' };
function resetPicker(saved) {
  picker = {};
  for (const [id] of PICKER_ROWS) {
    const legacy = PICKER_LEGACY[id];
    picker[id] = saved && Object.hasOwn(saved, id) ? Boolean(saved[id])
      : saved && legacy && Object.hasOwn(saved, legacy) ? Boolean(saved[legacy])
      : defaultPickerOn(id);
  }
}
resetPicker();
let classifier = { model: '', provider: '', upstream: '', taskDescription: '', minConfidence: 0.5, costIn: 0, costCurrency: 'RUB', labels: [] };
let smartPipeline = { enabled: false, allowedModels: [], defaults: { scout: '', prep: '', final: '' } };
let billing = { usdToRubRate: '85', usdToRubRateUpdatedAt: null, showUsageFooter: true, requestsPerMinute: '120', maxConcurrent: '3',
  payments: { provider: 'yookassa', enabled: false, shopId: '', receipt: { vatCode: null, paymentSubject: '', paymentMode: '' } } };
// The sample text survives re-renders of the classifier section and is reused by the connectivity check.
let sampleText = '';
// Index of the label row opened for editing; -1 shows every row read-only.
let labelEdit = -1;
// Index of the model whose fields are open; -1 shows the compact list.
let modelEdit = -1;
let freeModelEdit = -1;
// '' sends nothing; the others are sent to the provider as reasoning_effort unless the client chose its own.
const REASONING_OPTIONS = [
  ['', 'Provider default (not sent)'], ['none', 'none (reasoning off)'], ['low', 'low'], ['medium', 'medium'], ['high', 'high']
];

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === 'class') { node.className = value; } else { node.setAttribute(key, value); }
  }
  node.append(...children);
  return node;
}
function sayInto(id, text, ok) {
  const node = byId(id);
  node.textContent = text;
  node.className = 'msg ' + (ok ? 'ok' : 'err');
}
function say(text, ok) {
  sayInto('msg', text, ok);
}
async function api(method, path, body) {
  const answer = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await answer.json(); } catch (e) { }
  if (!answer.ok) {
    throw new Error((data && data.error) || ('Request failed with ' + answer.status));
  }
  if (data === null) {
    throw new Error('Unexpected response from the server. Reload the page and sign in again.');
  }
  return data;
}
function headersToText(headers) {
  return Object.entries(headers || {}).map(([name, value]) => name + ': ' + value).join('\n');
}
function textToHeaders(text, where) {
  const headers = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) { continue; }
    const at = line.indexOf(':');
    if (at <= 0) { throw new Error(where + ': each header line must look like "Name: value".'); }
    headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return headers;
}
function input(value, onInput, placeholder) {
  const node = el('input', { placeholder: placeholder || '', autocomplete: 'off', spellcheck: 'false' });
  node.value = value;
  node.addEventListener('input', () => onInput(node.value));
  return node;
}
function field(label, control) {
  return el('div', {}, el('label', {}, label), control);
}
function button(label, onClick, secondary) {
  const node = el('button', { type: 'button', class: secondary === false ? '' : 'secondary' }, label);
  node.addEventListener('click', onClick);
  return node;
}
function iconButton(glyph, title, onClick) {
  const node = el('button', { type: 'button', class: 'icon', title, 'aria-label': title }, glyph);
  node.addEventListener('click', onClick);
  return node;
}

function renderProviders() {
  const box = byId('providers');
  box.replaceChildren();
  providers.forEach((provider, index) => {
    const scheme = el('select', {}, ...['Bearer', 'Api-Key'].map(name => el('option', { value: name }, name)));
    scheme.value = provider.authScheme;
    scheme.addEventListener('change', () => { provider.authScheme = scheme.value; });
    const headers = el('textarea', { rows: '2', spellcheck: 'false', placeholder: 'Optional, one per line:  Name: value' });
    headers.value = provider.headers;
    headers.addEventListener('input', () => { provider.headers = headers.value; });
    const name = input(provider.name, value => { provider.name = value; }, 'openrouter');
    name.addEventListener('change', () => { renderModels(); renderClassifier(); });
    const known = view.keys[provider.keyEnv.trim()];
    const status = el('span', { class: known === true ? 'ok' : known === false ? 'err' : 'hint' },
      known === true ? 'Key found in the gateway environment'
        : known === false ? 'Variable is not set in gateway.env' : 'Save to check the key');
    box.append(el('div', { class: 'item' },
      el('div', { class: 'grid' },
        field('Name', name),
        field('Base URL', input(provider.baseUrl, value => { provider.baseUrl = value; }, 'https://openrouter.ai/api/v1')),
        field('Key variable', input(provider.keyEnv, value => { provider.keyEnv = value; }, 'OPENROUTER_API_KEY')),
        field('Auth scheme', scheme)),
      field('Outbound proxy URL (optional: http://user:password@host:port for geo-restricted providers)',
        input(provider.proxy || '', value => { provider.proxy = value; }, 'http://user:password@host:port')),
      field('Classification URL (optional: empty derives it from the Base URL host and the classifier mode)',
        input(provider.clsUrl || '', value => { provider.clsUrl = value; }, 'https://ai.api.cloud.yandex.net/foundationModels/v1/fewShotTextClassification')),
      field('Extra headers', headers),
      el('div', { class: 'row' }, button('Remove', () => { providers.splice(index, 1); render(); }), status)));
  });
  if (providers.length === 0) { box.append(el('div', { class: 'hint' }, 'No providers yet.')); }
}

function renderModels() {
  renderModelGroup(models, false);
  renderModelGroup(freeModels, true);
}
function renderModelGroup(group, free) {
  const box = byId(free ? 'free-models' : 'models');
  let edit = free ? freeModelEdit : modelEdit;
  const setEdit = index => { if (free) { freeModelEdit = index; } else { modelEdit = index; } };
  box.replaceChildren();
  if (edit >= group.length) { edit = -1; setEdit(-1); }
  const names = providers.map(provider => provider.name.trim()).filter(Boolean);
  const list = el('div', { class: 'model-table' });
  if (group.length === 0) {
    list.append(el('div', { class: 'labels-empty' }, free ? 'No free models yet.' : 'No models yet: only the built-in test models answer.'));
  }
  group.forEach((model, index) => {
    if (edit !== index) {
      const title = (model.displayName || '').trim() || model.id.trim() || '(new model)';
      const id = model.id.trim();
      const where = (model.provider || 'no provider') + ' \u00b7 ' + (model.upstream.trim() || 'no upstream model');
      const active = el('input', { type: 'checkbox', title: free ? 'Active in the free model pool' : 'Available in chat' });
      active.checked = model.active !== false;
      active.addEventListener('change', () => { model.active = active.checked; });
      list.append(el('div', { class: 'model-row' },
        el('span', { class: 'name' }, title),
        el('span', { class: 'meta' }, (id && id !== title ? id + ' \u00b7 ' : '') + where),
        active,
        button('Edit', () => { setEdit(index); renderModels(); })));
      return;
    }
    const select = el('select', {}, el('option', { value: '' }, '(choose a provider)'),
      ...names.map(name => el('option', { value: name }, name)));
    select.value = names.includes(model.provider) ? model.provider : '';
    select.addEventListener('change', () => { model.provider = select.value; });
    const effort = el('select', {}, ...REASONING_OPTIONS.map(([value, label]) => el('option', { value }, label)));
    effort.value = model.reasoningEffort;
    effort.addEventListener('change', () => { model.reasoningEffort = effort.value; });
    const tier = el('select', {}, el('option', { value: '' }, 'Default'), el('option', { value: 'flex' }, 'Flex'), el('option', { value: 'fast' }, 'Fast'));
    tier.value = model.serviceTier || '';
    tier.addEventListener('change', () => { model.serviceTier = tier.value; if (tier.value !== 'flex') { model.fallbackToStandard = false; fallback.checked = false; } fallback.disabled = tier.value !== 'flex'; });
    const fallback = el('input', { type: 'checkbox' });
    fallback.checked = Boolean(model.fallbackToStandard);
    fallback.disabled = tier.value !== 'flex';
    fallback.addEventListener('change', () => { model.fallbackToStandard = fallback.checked; });
    const currency = el('select', {}, el('option', { value: 'RUB' }, 'RUB (\u20bd / 1k)'), el('option', { value: 'USD' }, 'USD ($ / 1k)'));
    currency.value = model.costCurrency === 'USD' ? 'USD' : 'RUB';
    currency.addEventListener('change', () => {
      model.costCurrency = currency.value;
      model.priceInText = undefined;
      model.priceOutText = undefined;
    });
    const result = el('span', { class: 'hint' });
    const test = button('Test', async () => {
      test.disabled = true;
      result.className = 'hint';
      result.textContent = 'Testing...';
      try {
        const answer = await api('POST', '/admin/api/test', { model: model.id.trim(), free });
        result.className = answer.ok ? 'ok' : 'err';
        result.textContent = answer.ok
          ? 'OK, ' + answer.ms + ' ms'
          : 'Failed' + (answer.status ? ' (' + answer.status + ')' : '') + ': ' + answer.error;
      } catch (error) {
        result.className = 'err';
        result.textContent = error.message;
      } finally {
        test.disabled = false;
      }
    });
    const form = el('div', { class: 'item' },
      el('div', { class: 'grid' },
        field('Public model id', input(model.id, value => { model.id = value; }, 'medoed-default')),
        field('Display name (optional)', input(model.displayName || '', value => { model.displayName = value; }, 'Medoed Default')),
        field('Provider', select),
        field('Provider model', input(model.upstream, value => { model.upstream = value; }, 'openai/gpt-4o-mini')),
        field('Reasoning effort', effort)),
        el('div', { class: 'grid' },
        field('Service tier', tier),
        field('Max prompt price ($ / 1M, optional)', input(String(model.maxPromptPrice ?? ''), value => { model.maxPromptPrice = value; }, '0.5')),
        field('Max completion price ($ / 1M, optional)', input(String(model.maxCompletionPrice ?? ''), value => { model.maxCompletionPrice = value; }, '2.5'))),
        el('label', { class: 'check-line' }, fallback, el('span', {}, 'If Flex is unavailable, retry once at the standard tier without price limits (may cost more)')),
        el('div', { class: 'hint' }, 'Price limits are for OpenRouter routing, not billing. Set billing costs below for the most expensive possible tier, including standard fallback.'),
        el('div', { class: 'grid' },
        field('Cost In (per 1k tokens)', input(String(model.costIn ?? 0), value => { model.costIn = value; model.priceInText = undefined; model.priceOutText = undefined; }, '0.3')),
        field('Cost Out (per 1k tokens)', input(String(model.costOut ?? 0), value => { model.costOut = value; model.priceInText = undefined; model.priceOutText = undefined; }, '0.5')),
        field('Cost Cache (per 1k tokens)', input(String(model.costCache ?? 0), value => { model.costCache = value; }, '0.075')),
        field('Price currency', currency)),
        ...(free ? [el('div', { class: 'grid' },
        field('Token limit per user', input(String(model.tokenLimit ?? 1000000), value => { model.tokenLimit = value; }, '1000000')),
        field('Reset after (hours)', input(String(model.resetHours ?? 24), value => { model.resetHours = value; }, '24')))] : []),
        el('label', { class: 'check-line' }, (() => {
        const on = el('input', { type: 'checkbox' });
        on.checked = model.active !== false;
        on.addEventListener('change', () => { model.active = on.checked; });
        return on;
      })(), el('span', {}, free ? 'Active \u2014 selected for the free model pool' : 'Active \u2014 available in chat')),
      ...(!free ? [el('label', { class: 'check-line' }, (() => {
        const on = el('input', { type: 'checkbox' });
        on.checked = model.showByDefault !== false;
        on.addEventListener('change', () => { model.showByDefault = on.checked; });
        return on;
      })(), el('span', {}, 'Show in chat by default \u2014 users can add other active models'))] : []),
      el('div', { class: 'row' },
        button('Done', () => { setEdit(-1); renderModels(); renderSmartPipeline(); renderClassifier(); }),
        test,
        button('Remove', () => { group.splice(index, 1); setEdit(-1); renderModels(); renderSmartPipeline(); renderClassifier(); }),
        result));
    form.addEventListener('change', () => { renderSmartPipeline(); renderClassifier(); });
    list.append(form);
  });
  box.append(list);
  if (free) { return; }
  box.append(el('div', { class: 'hint', style: 'margin-top:8px' },
    'Built-in chat entries. Off hides them from the chat list; Smart phases and the classifier keep working.'));
  for (const [id, label] of PICKER_ROWS) {
    const toggle = el('input', { type: 'checkbox' });
    toggle.checked = Boolean(picker[id]);
    toggle.addEventListener('change', () => { picker[id] = toggle.checked; });
    box.append(el('label', { class: 'check-line' }, toggle, el('span', {}, label + ' (' + id + ')')));
  }
}

const transportOf = upstream => (upstream.trim().startsWith('cls://') ? 'yandex-cls' : 'openai');
const modelOptionLabel = id => {
  const found = models.find(item => item.id.trim() === id);
  const name = found && found.displayName ? found.displayName.trim() : '';
  return name && name !== id ? name + ' (' + id + ')' : id;
};

// What the gateway will call for the current form, and whether the form contradicts itself.
function classifierEndpoint() {
  const note = (text, bad) => ({ text, bad: Boolean(bad) });
  const upstream = classifier.upstream.trim();
  if (!upstream) { return note(classifier.model ? '' : 'Off: enter a cls:// URI or an OpenRouter model id and choose a provider.'); }
  const provider = providers.find(item => item.name.trim() === classifier.provider);
  if (!provider) { return note('Choose a provider.'); }
  if (/^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:~-]*$/.test(upstream)) {
    try {
      return note('OpenRouter decision model. POST ' + new URL(provider.baseUrl.trim()).origin + '/api/alpha/decisions');
    } catch (e) {
      return note('The Base URL of this provider is not a valid URL.', true);
    }
  }
  if (!upstream.startsWith('cls://')) {
    return note('Use a cls:// URI or an OpenRouter model id such as perplexity/pplx-decider-flash-v1.2', true);
  }
  const prompt = classifier.taskDescription.trim() !== '';
  const mode = prompt ? 'Prompt-based classifier. ' : 'Fine-tuned classifier. ';
  const own = (provider.clsUrl || '').trim();
  if (own) {
    const wrong = prompt ? own.endsWith('/textClassification') : own.endsWith('/fewShotTextClassification');
    return wrong
      ? note(mode + 'POST ' + own + ' - this Classification URL belongs to the other mode: use '
        + (prompt ? 'fewShotTextClassification' : 'textClassification') + ' or clear it.', true)
      : note(mode + 'POST ' + own);
  }
  try {
    return note(mode + 'POST ' + new URL(provider.baseUrl.trim()).origin + '/foundationModels/v1/'
      + (prompt ? 'fewShotTextClassification' : 'textClassification'));
  } catch (e) {
    return note('The Base URL of this provider is not a valid URL.', true);
  }
}

function renderClassifier() {
  const box = byId('classifier');
  box.replaceChildren();
  const names = providers.map(provider => provider.name.trim()).filter(Boolean);
  const clsIds = models.filter(model => model.id.trim() && transportOf(model.upstream) === 'yandex-cls').map(model => model.id.trim());
  const genIds = models.filter(model => model.id.trim() && transportOf(model.upstream) === 'openai').map(model => model.id.trim());
  const shown = el('span', { class: 'hint' });
  const showEndpoint = () => {
    const state = classifierEndpoint();
    shown.textContent = state.text;
    shown.className = state.bad ? 'err' : 'hint';
  };
  // The older form (a registered cls:// model) is offered only while such a model exists.
  const legacy = clsIds.length > 0 || classifier.model
    ? el('select', {}, el('option', { value: '' }, '(none)'), ...clsIds.map(id => el('option', { value: id }, id)))
    : null;
  if (legacy) {
    legacy.value = clsIds.includes(classifier.model) ? classifier.model : '';
    classifier.model = legacy.value;
    legacy.addEventListener('change', () => {
      classifier.model = legacy.value;
      if (legacy.value) { classifier.upstream = ''; classifier.provider = ''; }
      renderClassifier();
    });
  }
  const provider = el('select', {}, el('option', { value: '' }, '(choose a provider)'),
    ...names.map(name => el('option', { value: name }, name)));
  provider.value = names.includes(classifier.provider) ? classifier.provider : '';
  classifier.provider = provider.value;
  provider.addEventListener('change', () => { classifier.provider = provider.value; showEndpoint(); });
  const uri = input(classifier.upstream, value => {
    classifier.upstream = value;
    if (value.trim() && legacy) { classifier.model = ''; legacy.value = ''; }
    showEndpoint();
  }, 'cls://<folder id>/<model> or perplexity/pplx-decider-flash-v1.2');
  showEndpoint();
  const confidence = input(String(classifier.minConfidence), value => { classifier.minConfidence = value; }, '0.5');
  const clsPrice = input(String(classifier.costIn), value => { classifier.costIn = value; }, '0');
  const clsCurrency = el('select', {}, el('option', { value: 'RUB' }, 'RUB'), el('option', { value: 'USD' }, 'USD'));
  clsCurrency.value = classifier.costCurrency === 'USD' ? 'USD' : 'RUB';
  clsCurrency.addEventListener('change', () => { classifier.costCurrency = clsCurrency.value; });
  const task = el('textarea', {
    rows: '3', spellcheck: 'false',
    placeholder: 'Empty for a fine-tuned classifier. For a prompt-based YandexGPT classifier describe the task, '
      + 'for example: Decide what the user asks for. Use the label code for programming questions.'
  });
  task.value = classifier.taskDescription;
  task.addEventListener('input', () => { classifier.taskDescription = task.value; showEndpoint(); });
  box.append(el('div', { class: 'grid' }, field('Classifier provider', provider), field('Classifier URI', uri),
    field('Minimum confidence (0-1)', confidence),
    field('Price per 1000 input tokens (0 = not charged)', clsPrice), field('Price currency', clsCurrency)), shown,
  field('Task description (prompt-based classifier, optional)', task),
  el('div', { class: 'hint' }, 'With a task description the labels below are sent to the provider as the classes to choose from.'));
  if (legacy) { box.append(el('div', { class: 'grid' }, field('Or a registered cls:// model (older form)', legacy))); }
  const labelList = el('div', { class: 'labels' });
  if (classifier.labels.length === 0) {
    labelList.append(el('div', { class: 'labels-empty' }, 'No labels yet: add one below.'));
  }
  classifier.labels.forEach((row, index) => {
    if (labelEdit === index) {
      const name = input(row.label, value => { row.label = value; }, 'label returned by the classifier');
      const target = el('select', {}, el('option', { value: '' }, '(choose a model)'),
        ...genIds.map(id => el('option', { value: id }, id)));
      target.value = genIds.includes(row.model) ? row.model : '';
      target.addEventListener('change', () => { row.model = target.value; });
      labelList.append(el('div', { class: 'label-row' }, name, target,
        button('Done', () => { labelEdit = -1; renderClassifier(); }),
        iconButton('\u00d7', 'Remove this label', () => {
          classifier.labels.splice(index, 1); labelEdit = -1; renderClassifier();
        })));
      return;
    }
    labelList.append(el('div', { class: 'label-row' },
      el('span', { class: row.label.trim() ? 'label-name' : 'label-name label-empty' },
        row.label.trim() || '(empty label)'),
      el('span', { class: 'label-arrow' }, '\u2192'),
      el('span', { class: 'label-model' }, row.model || '(choose a model)'),
      iconButton('\u270e', 'Edit this label', () => { labelEdit = index; renderClassifier(); }),
      iconButton('\u00d7', 'Remove this label', () => {
        classifier.labels.splice(index, 1); labelEdit = -1; renderClassifier();
      })));
  });
  box.append(labelList);
  const result = el('span', { class: 'hint' });
  const sample = input(sampleText, value => { sampleText = value; }, 'Sample text to classify (saved configuration)');
  const check = button('Classify', async () => {
    check.disabled = true;
    result.className = 'hint';
    result.textContent = 'Classifying...';
    try {
      const answer = await api('POST', '/admin/api/classify', { text: sample.value });
      const top = answer.predictions.map(item => item.label + ' ' + item.confidence.toFixed(2)).join(', ');
      result.className = answer.problem ? 'err' : 'ok';
      result.textContent = (answer.problem ? answer.problem + ': ' : 'routes to ' + answer.routed.modelId + ': ') + top;
    } catch (error) {
      result.className = 'err';
      result.textContent = error.message;
    } finally {
      check.disabled = false;
    }
  });
  box.append(el('div', { class: 'row' }, button('Add label', () => {
    classifier.labels.push({ label: '', model: '' });
    labelEdit = classifier.labels.length - 1;
    renderClassifier();
  })),
  el('div', { class: 'row' }, sample, check, result));
}

const SMART_ROLE_DEFS = [
  ['scout', '1. Scout (Read / Search / Logs / Tests)'],
  ['prep', '2. Prep (packet for final)'],
  ['final', '3. Final (strong model)']
];

function renderSmartPipeline() {
  const box = byId('smart-pipeline');
  if (!box) { return; }
  box.replaceChildren();
  const genIds = models.filter(model => model.id.trim() && transportOf(model.upstream) === 'openai').map(model => model.id.trim());
  smartPipeline.allowedModels = smartPipeline.allowedModels.filter(id => genIds.includes(id));

  const toggle = el('input', { type: 'checkbox' });
  toggle.checked = Boolean(smartPipeline.enabled);
  toggle.addEventListener('change', () => {
    smartPipeline.enabled = toggle.checked;
    if (smartPipeline.enabled && genIds.length > 0) {
      for (const [role] of SMART_ROLE_DEFS) {
        if (!smartPipeline.defaults[role] || !genIds.includes(smartPipeline.defaults[role])) {
          smartPipeline.defaults[role] = genIds[0];
        }
        if (!smartPipeline.allowedModels.includes(smartPipeline.defaults[role])) {
          smartPipeline.allowedModels.push(smartPipeline.defaults[role]);
        }
      }
    }
    renderSmartPipeline();
  });
  box.append(el('label', { class: 'check-line' }, toggle,
    el('span', {}, 'Enable Smart Pipeline (virtual model id "smart" in the IDE)')));

  const chips = el('div', { class: 'chips' });
  if (genIds.length === 0) {
    chips.append(el('span', { class: 'hint' }, 'Add at least one generation model above first.'));
  } else {
    genIds.forEach(id => {
      const cb = el('input', { type: 'checkbox' });
      cb.checked = smartPipeline.allowedModels.includes(id);
      cb.addEventListener('change', () => {
        if (cb.checked) {
          if (!smartPipeline.allowedModels.includes(id)) { smartPipeline.allowedModels.push(id); }
        } else {
          smartPipeline.allowedModels = smartPipeline.allowedModels.filter(item => item !== id);
        }
        renderSmartPipeline();
      });
      chips.append(el('label', { class: 'check-line' }, cb, el('span', { class: 'mono' }, modelOptionLabel(id))));
    });
  }
  box.append(field('Allowed models (exposed to IDE users for custom role selection)', chips));

  const pool = smartPipeline.allowedModels.length > 0 ? smartPipeline.allowedModels : genIds;
  const roleFields = SMART_ROLE_DEFS.map(([role, title]) => {
    const select = el('select', {}, el('option', { value: '' }, '(choose a model)'),
      ...pool.map(id => el('option', { value: id }, modelOptionLabel(id))));
    select.value = pool.includes(smartPipeline.defaults[role]) ? smartPipeline.defaults[role] : '';
    smartPipeline.defaults[role] = select.value;
    select.addEventListener('change', () => {
      smartPipeline.defaults[role] = select.value;
      if (select.value && !smartPipeline.allowedModels.includes(select.value)) {
        smartPipeline.allowedModels.push(select.value);
      }
    });
    return field(title, select);
  });
  box.append(el('div', { class: 'grid' }, ...roleFields),
    el('div', { class: 'hint', style: 'margin-top:8px' },
      'When "smart" is selected in the IDE, requests automatically switch between Scout, Prep and Final '
      + 'by task phase unless the user picks custom models from the allowed list above.'));
}

function renderBilling() {
  const box = byId('billing');
  if (!box) { return; }
  box.replaceChildren();
  const toggle = el('input', { type: 'checkbox' });
  toggle.checked = Boolean(billing.showUsageFooter);
  toggle.addEventListener('change', () => { billing.showUsageFooter = toggle.checked; });
  box.append(el('label', { class: 'check-line' }, toggle,
    el('span', {}, 'Show single-line usage & cost footer in chat replies (role \u00b7 model \u00b7 in \u00b7 out \u00b7 $)')));
  box.append(el('div', { class: 'grid' },
    field('Requests per minute, per account (0 = no limit)', input(String(billing.requestsPerMinute), value => { billing.requestsPerMinute = value; }, '120')),
    field('Simultaneous requests, per account (0 = no limit)', input(String(billing.maxConcurrent), value => { billing.maxConcurrent = value; }, '3'))),
    el('div', { class: 'hint', style: 'margin-top:8px' },
      'Over a limit the gateway answers 429 with Retry-After before any provider call, so it costs nothing. Click "Save all settings" in Models to apply.'));
      }

      function renderFinance() {
      const box = byId('finance-settings');
      box.replaceChildren();
      const provider = el('select', { id: 'finance-provider' }, el('option', { value: 'yookassa' }, 'YooKassa'));
      provider.setAttribute('aria-label', 'Payment provider');
  provider.value = billing.payments.provider;
      provider.addEventListener('change', () => { billing.payments.provider = provider.value; });
      const enabled = el('input', { id: 'finance-enabled', type: 'checkbox' });
      enabled.checked = billing.payments.enabled;
      enabled.addEventListener('change', () => { billing.payments.enabled = enabled.checked; });
      const shopId = input(billing.payments.shopId, value => { billing.payments.shopId = value; }, 'Shop ID');
      shopId.id = 'finance-shop-id';
  shopId.setAttribute('aria-label', 'YooKassa Shop ID');
      shopId.autocomplete = 'off';
      const receipt = billing.payments.receipt;
      const selectReceipt = (id, label, options, current, update) => {
        const select = el('select', { id }, ...options.map(([value, name]) => el('option', { value }, name)));
        select.setAttribute('aria-label', label);
        select.value = current;
        select.addEventListener('change', () => update(select.value));
        return select;
      };
      const vat = selectReceipt('finance-receipt-vat', 'Receipt VAT', [
        ['', 'Select VAT'], ['1', '1 — No VAT'], ['2', '2 — 0%'], ['3', '3 — 10%'], ['4', '4 — 20%'],
        ['5', '5 — 10/110'], ['6', '6 — 20/120'], ['7', '7 — 5%'], ['8', '8 — 7%'],
        ['9', '9 — 5/105'], ['10', '10 — 7/107'], ['11', '11 — 22%'], ['12', '12 — 22/122']
      ], receipt.vatCode === null ? '' : String(receipt.vatCode), value => { receipt.vatCode = value ? Number(value) : null; });
      const subject = selectReceipt('finance-receipt-subject', 'Receipt payment subject', [
        ['', 'Select subject'], ['service', 'Service'], ['payment', 'Payment'], ['another', 'Other subject']
      ], receipt.paymentSubject, value => { receipt.paymentSubject = value; });
      const mode = selectReceipt('finance-receipt-mode', 'Receipt payment mode', [
        ['', 'Select mode'], ['full_payment', 'Full payment'], ['full_prepayment', 'Full prepayment']
      ], receipt.paymentMode, value => { receipt.paymentMode = value; });
      const rate = input(String(billing.usdToRubRate), value => { billing.usdToRubRate = value; }, '85');
      rate.id = 'finance-rate';
  rate.setAttribute('aria-label', 'USD to RUB exchange rate');
      const publicUrl = view.paymentPublicUrl || '';
      const updatedAt = billing.usdToRubRateUpdatedAt;
      const age = updatedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(updatedAt)) / 3600000)) : null;
      const rateStatus = updatedAt
        ? 'CBR rate updated ' + new Date(updatedAt).toLocaleString() + ' (' + age + ' hours ago)' + (age >= 48 ? ' — stale' : '') + '.'
        : 'CBR rate has not been updated yet (or was changed manually).';
      box.append(el('div', { class: 'grid' },
      field('Payment provider', provider), field('YooKassa Shop ID', shopId),
      field('USD / RUB exchange rate (1 $ = X \u20bd)', rate),
      field('Receipt VAT', vat), field('Receipt payment subject', subject), field('Receipt payment mode', mode)),
      el('p', { class: 'hint' }, 'Choose receipt parameters with your accountant. New payments are blocked until all receipt parameters are set.'),
      el('p', { class: 'hint', id: 'finance-rate-status' }, rateStatus + ' Updated automatically every hour; manual changes last until the next update.'),
      el('label', { class: 'check-line' }, enabled, el('span', {}, 'Accept new payments')),
      el('p', { class: 'hint' }, 'Changing the shop is blocked while unfinished payments exist. The exchange rate also converts RUB model prices to USD.'),
      el('p', { class: 'hint', id: 'finance-secret-status' }, 'YooKassa secret key: ' + (view.paymentSecretSet ? 'set' : 'not set')),
      el('p', { class: 'hint', id: 'finance-public-url' }, 'Public URL: ' + (publicUrl || 'not configured')),
      el('p', { class: 'hint', id: 'finance-webhook' }, 'YooKassa webhook: ' + (publicUrl ? publicUrl + '/auth/api/payments/yookassa/webhook' : 'not configured')),
      el('p', { class: 'hint' }, 'Enable payment.succeeded and payment.canceled notifications in YooKassa.'));
      }

      function rubRate() {
  const rate = Number(String(billing.usdToRubRate ?? '85').replace(',', '.'));
  return rate > 0 ? rate : 85;
}
function perMillionUsd(costPer1k, currency) {
  const n = Number(String(costPer1k ?? '0').replace(',', '.')) || 0;
  const per1k = currency === 'USD' ? n : n / rubRate();
  return per1k * 1000;
}
function trimNum(value) {
  if (!Number.isFinite(value)) { return ''; }
  return value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '') || '0';
}
function money(value) {
  return '$' + Number(value).toFixed(2);
}
function ensurePriceTexts(model) {
  if (model.priceInText === undefined) {
    model.priceInText = trimNum(perMillionUsd(model.costIn, model.costCurrency));
  }
  if (model.priceOutText === undefined) {
    model.priceOutText = trimNum(perMillionUsd(model.costOut, model.costCurrency));
  }
}
function applyPriceText(model) {
  const pin = Number(String(model.priceInText).replace(',', '.'));
  const pout = Number(String(model.priceOutText).replace(',', '.'));
  if (!(pin >= 0) || !(pout >= 0)) { return; }
  if (model.costCurrency !== 'USD') {
    const cache = Number(String(model.costCache ?? '0').replace(',', '.')) || 0;
    model.costCache = cache / rubRate();
    model.costCurrency = 'USD';
  }
  model.costIn = pin / 1000;
  model.costOut = pout / 1000;
}
function renderRouterFees() {
  const box = byId('router-fees');
  box.replaceChildren();
  const named = providers.filter(provider => provider.name.trim());
  if (!named.length) {
    box.append(el('div', { class: 'hint' }, 'Add a provider under Router first.'));
    return;
  }
  const grid = el('div', { class: 'grid' });
  for (const provider of named) {
    grid.append(field(provider.name.trim() + ' fee, %', input(String(provider.feePercent ?? 0), value => { provider.feePercent = value; }, '5.5')));
  }
  box.append(grid);
}

function renderPrices() {
  renderRouterFees();
  const box = byId('prices');
  box.replaceChildren();
  if (!models.length) {
    box.append(el('div', { class: 'hint' }, 'No models yet. Add them under Router.'));
    return;
  }
  const table = el('table', {}, el('thead', {}, el('tr', {},
    el('th', {}, 'Model'),
    el('th', {}, 'In, $ / 1M'),
    el('th', {}, 'Out, $ / 1M'),
    el('th', {}, 'IDE fee, %'))));
  const body = el('tbody', {});
  for (const model of models) {
    const name = (model.displayName || '').trim() || model.id.trim() || '(new model)';
    const preview = el('div', { class: 'hint' }, '');
    const paint = () => {
      const inn = Number(String(model.priceInText ?? perMillionUsd(model.costIn, model.costCurrency)).replace(',', '.'));
      const out = Number(String(model.priceOutText ?? perMillionUsd(model.costOut, model.costCurrency)).replace(',', '.'));
      const fee = Number(String(model.feePercent ?? 0).replace(',', '.'));
      preview.textContent = (inn >= 0 ? money(inn) : '$—') + ' / ' + (out >= 0 ? money(out) : '$—') + ' per 1M'
        + (fee >= 0 ? ' · fee ' + trimNum(fee) + '%' : '');
    };
    const onPrice = (which, value) => {
      ensurePriceTexts(model);
      model[which] = value;
      applyPriceText(model);
      paint();
    };
    const inInput = input(trimNum(perMillionUsd(model.costIn, model.costCurrency)), value => onPrice('priceInText', value), '1.50');
    const outInput = input(trimNum(perMillionUsd(model.costOut, model.costCurrency)), value => onPrice('priceOutText', value), '7.50');
    const feeInput = input(String(model.feePercent ?? 0), value => { model.feePercent = value; paint(); }, '0');
    paint();
    body.append(el('tr', {},
      el('td', {}, el('div', {}, name), preview),
      el('td', {}, inInput),
      el('td', {}, outInput),
      el('td', {}, feeInput)));
  }
  table.append(body);
  box.append(table);
}
function commitPrices() {
  for (const model of models) {
    ensurePriceTexts(model);
    applyPriceText(model);
  }
}

function render() {
  renderProviders();
  renderModels();
  renderSmartPipeline();
  renderBilling();
  renderFinance();
  renderClassifier();
  renderPrices();
}

function checkTitle(item) {
  if (item.scope === 'provider') {
    return 'provider ' + item.name + (item.role === 'classification' ? ' (classification host)' : '');
  }
  if (item.scope === 'classifier') { return 'classifier: ' + item.provider + ' / ' + item.upstream; }
  return 'model ' + item.name + ': ' + item.provider + ' / ' + item.upstream;
}

function renderCheck(result) {
  const box = byId('check-results');
  box.replaceChildren();
  if (result.total === 0) {
    box.append(el('div', { class: 'hint' }, 'Nothing to check: add a provider and save first.'));
    return;
  }
  box.append(el('div', { class: 'msg ' + (result.ok ? 'ok' : 'err') },
    result.passed + ' of ' + result.total + ' checks passed in ' + (result.ms / 1000).toFixed(1) + ' s, at '
    + new Date(result.checkedAt).toLocaleTimeString() + '.'));
  for (const item of result.items) {
    const parts = [
      el('div', { class: 'row' },
        el('span', { class: 'badge ' + (item.ok ? 'ok' : 'err') }, item.ok ? 'OK' : item.code),
        el('strong', {}, checkTitle(item)),
        el('span', { class: 'hint' }, (item.status ? 'HTTP ' + item.status + ', ' : '') + item.ms + ' ms')),
      el('div', { class: 'line hint mono' }, (item.scope === 'provider' ? 'GET ' : 'POST ') + item.endpoint),
      el('div', { class: 'line ' + (item.ok ? 'hint' : 'err') }, item.message)
    ];
    if (item.detail) { parts.push(el('div', { class: 'line hint mono' }, 'Provider says: ' + item.detail)); }
    if (item.requestId) { parts.push(el('div', { class: 'line hint mono' }, 'Request id: ' + item.requestId)); }
    parts.push(el('div', { class: 'line hint' }, 'Key variable ' + item.keyEnv + ': ' + (item.keyPresent ? 'set' : 'NOT SET')));
    box.append(el('div', { class: 'item' }, ...parts));
  }
}

function apply(next) {
  view = next;
  providers = Object.entries(next.config.providers).map(([name, provider]) => ({
    name, baseUrl: provider.baseUrl, keyEnv: provider.keyEnv,
    authScheme: provider.authScheme || 'Bearer', headers: headersToText(provider.headers),
    clsUrl: provider.clsUrl || '', proxy: provider.proxy || '',
    feePercent: provider.feePercent ?? 0
  }));
  const readModels = group => (group || []).map(model => ({
    id: model.id, displayName: model.displayName || '', provider: model.provider, upstream: model.upstream,
    active: model.active !== false, showByDefault: model.showByDefault !== false,
    reasoningEffort: model.reasoningEffort || '',
    serviceTier: model.serviceTier || '', fallbackToStandard: model.fallbackToStandard === true,
    maxPromptPrice: model.maxPrice?.prompt ?? '', maxCompletionPrice: model.maxPrice?.completion ?? '',
    costIn: model.costIn ?? 0, costOut: model.costOut ?? 0, costCache: model.costCache ?? 0,
    feePercent: model.feePercent ?? 0,
    costCurrency: model.costCurrency || 'RUB',
    tokenLimit: model.tokenLimit ?? 1000000, resetHours: model.resetHours ?? 24
    }));
    models = readModels(next.config.models);
    freeModels = readModels(next.config.freeModels);
    const saved = next.config.classifier || { model: '', labels: {}, minConfidence: 0.5 };
  classifier = {
    model: saved.model || '', provider: saved.provider || '', upstream: saved.upstream || '',
    taskDescription: saved.taskDescription || '', minConfidence: saved.minConfidence,
    costIn: saved.costIn ?? 0, costCurrency: saved.costCurrency || 'RUB',
    labels: Object.entries(saved.labels).map(([label, model]) => ({ label, model }))
  };
  const savedSmart = next.config.smartPipeline || { enabled: false, allowedModels: [], defaults: {} };
  const savedDefaults = savedSmart.defaults || {};
  smartPipeline = {
    enabled: Boolean(savedSmart.enabled),
    allowedModels: Array.isArray(savedSmart.allowedModels) ? savedSmart.allowedModels.slice() : [],
    defaults: {
      scout: savedDefaults.scout || '',
      prep: savedDefaults.prep || savedDefaults.planner || '',
      final: savedDefaults.final || savedDefaults.coder || ''
    }
  };
  resetPicker(next.config.picker);
  const savedBilling = next.config.billing || { usdToRubRate: 85, showUsageFooter: true };
  billing = {
    usdToRubRate: String(savedBilling.usdToRubRate ?? 85),
    usdToRubRateUpdatedAt: savedBilling.usdToRubRateUpdatedAt ?? null,
    showUsageFooter: savedBilling.showUsageFooter !== false,
    requestsPerMinute: String(savedBilling.requestsPerMinute ?? 120),
    maxConcurrent: String(savedBilling.maxConcurrent ?? 3),
    payments: {
      provider: savedBilling.payments?.provider || 'yookassa',
      enabled: savedBilling.payments?.enabled === true,
      shopId: savedBilling.payments?.shopId || '',
      receipt: {
        vatCode: savedBilling.payments?.receipt?.vatCode ?? null,
        paymentSubject: savedBilling.payments?.receipt?.paymentSubject || '',
        paymentMode: savedBilling.payments?.receipt?.paymentMode || ''
      }
    }
    };
  byId('updated').textContent = next.updatedAt
    ? 'Saved ' + new Date(next.updatedAt).toLocaleString()
    : 'Nothing saved yet: only the built-in test models answer.';
  byId('info').textContent = 'Built-in test models: ' + next.mockModels.join(', ')
    + '. Client authentication on the gateway: ' + (next.clientAuthRequired ? 'required' : 'off (internal network only)') + '.';
  render();
  if (location.hash === '#blog') showView();
  }

  function buildConfig() {
  const config = { version: 1, providers: {}, models: [], freeModels: [] };
  for (const provider of providers) {
    const name = provider.name.trim();
    if (!name) { throw new Error('A provider has no name.'); }
    if (Object.hasOwn(config.providers, name)) { throw new Error('The provider name "' + name + '" is used twice.'); }
    const feePercent = Number(String(provider.feePercent ?? '0').replace(',', '.'));
    if (!(feePercent >= 0 && feePercent < 100)) {
      throw new Error('Provider "' + name + '": router fee must be a percent from 0 up to 100, not including 100.');
    }
    config.providers[name] = {
      baseUrl: provider.baseUrl.trim(),
      keyEnv: provider.keyEnv.trim(),
      authScheme: provider.authScheme,
      headers: textToHeaders(provider.headers, 'Provider "' + name + '"'),
      feePercent
    };
    if (provider.clsUrl && provider.clsUrl.trim()) { config.providers[name].clsUrl = provider.clsUrl.trim(); }
    if (provider.proxy && provider.proxy.trim()) { config.providers[name].proxy = provider.proxy.trim(); }
  }
  const usdToRubRate = Number(String(billing.usdToRubRate ?? '85').replace(',', '.'));
  if (!(usdToRubRate > 0)) { throw new Error('Exchange rate must be a positive number.'); }
  for (const [group, target] of [[models, config.models], [freeModels, config.freeModels]]) {
    for (const model of group) {
      let costIn = Number(String(model.costIn ?? '0').replace(',', '.'));
      let costOut = Number(String(model.costOut ?? '0').replace(',', '.'));
      let costCache = Number(String(model.costCache ?? '0').replace(',', '.'));
      let costCurrency = model.costCurrency === 'USD' ? 'USD' : 'RUB';
      if (model.priceInText !== undefined || model.priceOutText !== undefined) {
        const pin = Number(String(model.priceInText ?? '').replace(',', '.'));
        const pout = Number(String(model.priceOutText ?? '').replace(',', '.'));
        if (!(pin >= 0) || !(pout >= 0)) {
          throw new Error('Model "' + model.id.trim() + '": In and Out must be numbers, 0 or more, in USD per 1M tokens.');
        }
        if (costCurrency !== 'USD') { costCache = costCache / usdToRubRate; }
        costIn = pin / 1000;
        costOut = pout / 1000;
        costCurrency = 'USD';
      }
      const feePercent = Number(String(model.feePercent ?? '0').replace(',', '.'));
      if (!(costIn >= 0) || !(costOut >= 0) || !(costCache >= 0)) {
        throw new Error('Model "' + model.id.trim() + '": costs must be non-negative numbers.');
      }
      if (!(feePercent >= 0 && feePercent <= 100)) {
        throw new Error('Model "' + model.id.trim() + '": IDE fee must be a percent from 0 to 100.');
      }
      const displayName = (model.displayName || '').trim();
      let limits = {};
      if (target === config.freeModels) {
        const tokenLimit = Number(String(model.tokenLimit ?? '').trim());
        const resetHours = Number(String(model.resetHours ?? '').trim());
        if (!Number.isSafeInteger(tokenLimit) || tokenLimit < 1 || tokenLimit > 1000000000 ||
            !Number.isSafeInteger(resetHours) || resetHours < 1 || resetHours > 8760) {
          throw new Error('Model "' + model.id.trim() + '": token limit must be 1–1000000000 and reset hours 1–8760 (whole numbers).');
        }
        limits = { tokenLimit, resetHours };
      }
      const maxPrice = {};
      for (const [key, value] of [['prompt', model.maxPromptPrice], ['completion', model.maxCompletionPrice]]) {
        const text = String(value ?? '').trim().replace(',', '.');
        if (text) {
          const price = Number(text);
          if (!Number.isFinite(price) || price < 0 || price > 100000) {
            throw new Error('Model "' + model.id.trim() + '": max ' + key + ' price must be between 0 and 100000.');
          }
          maxPrice[key] = price;
        }
      }
      target.push({
        id: model.id.trim(), ...(displayName ? { displayName } : {}),
        active: model.active !== false,
        ...(target === config.models ? { showByDefault: model.showByDefault !== false } : {}),
        provider: model.provider, upstream: model.upstream.trim(), reasoningEffort: model.reasoningEffort,
        serviceTier: model.serviceTier || '', fallbackToStandard: model.fallbackToStandard === true,
        ...(Object.keys(maxPrice).length ? { maxPrice } : {}),
        costIn, costOut, costCache, feePercent, costCurrency, ...limits
        });
    }
  }
  const wholeLimit = (value, label) => {
    const num = Number(String(value ?? '').trim() === '' ? 0 : value);
    if (!Number.isInteger(num) || num < 0) { throw new Error(label + ' must be a whole number, 0 or more.'); }
    return num;
  };
  config.billing = {
    usdToRubRate,
    usdToRubRateUpdatedAt: billing.usdToRubRateUpdatedAt,
    showUsageFooter: Boolean(billing.showUsageFooter),
    requestsPerMinute: wholeLimit(billing.requestsPerMinute, 'Requests per minute'),
    maxConcurrent: wholeLimit(billing.maxConcurrent, 'Simultaneous requests'),
    payments: { provider: billing.payments.provider, enabled: billing.payments.enabled, shopId: billing.payments.shopId.trim(),
      receipt: { ...billing.payments.receipt } }
    };
  const minConfidence = Number(classifier.minConfidence);
  if (!(minConfidence >= 0 && minConfidence <= 1)) { throw new Error('Minimum confidence must be a number from 0 to 1.'); }
  // The direct URI and the older registered-model form are exclusive; a provider alone means "off".
  const upstream = classifier.upstream.trim();
  config.classifier = {
    model: upstream ? '' : classifier.model,
    provider: upstream ? classifier.provider : '',
    upstream,
    minConfidence,
    labels: {}
  };
  const taskDescription = classifier.taskDescription.trim();
  if (taskDescription) { config.classifier.taskDescription = taskDescription; }
  const classifierPrice = Number(classifier.costIn);
  if (!(classifierPrice >= 0)) { throw new Error('Classifier price must be a number, 0 or more.'); }
  if (classifierPrice > 0) { config.classifier.costIn = classifierPrice; config.classifier.costCurrency = classifier.costCurrency; }
  for (const row of classifier.labels) {
    const label = row.label.trim();
    if (!label && !row.model) { continue; }
    if (!label || !row.model) { throw new Error('Each classifier label needs a name and a target model.'); }
    if (Object.hasOwn(config.classifier.labels, label)) { throw new Error('The label "' + label + '" is used twice.'); }
    config.classifier.labels[label] = row.model;
  }
  const scout = (smartPipeline.defaults.scout || '').trim();
  const prep = (smartPipeline.defaults.prep || '').trim();
  const finalRole = (smartPipeline.defaults.final || '').trim();
  if (smartPipeline.enabled && (!scout || !prep || !finalRole)) {
    throw new Error('Smart Pipeline: choose a default model for Scout, Prep and Final.');
  }
  const allowed = smartPipeline.allowedModels.map(id => id.trim()).filter(Boolean);
  for (const roleId of [scout, prep, finalRole]) {
    if (roleId && !allowed.includes(roleId)) { allowed.push(roleId); }
  }
  config.smartPipeline = {
    enabled: Boolean(smartPipeline.enabled),
    allowedModels: allowed,
    defaults: { scout, prep, final: finalRole }
  };
  config.picker = {};
  for (const [id] of PICKER_ROWS) { config.picker[id] = Boolean(picker[id]); }
  return config;
}

byId('add-provider').addEventListener('click', () => {
  providers.push({ name: '', baseUrl: '', keyEnv: '', authScheme: 'Bearer', headers: '', proxy: '' });
  render();
});
byId('add-openrouter').addEventListener('click', () => { providers.push({ ...PRESETS.openrouter }); render(); });
byId('add-yandex').addEventListener('click', () => { providers.push({ ...PRESETS.yandex }); render(); });
byId('add-model').addEventListener('click', () => {
  const first = models.some(model => model.id === 'medoed-default') ? '' : 'medoed-default';
  const displayName = first === 'medoed-default' ? 'Medoed Default' : '';
  models.push({ id: first, displayName, active: true, showByDefault: false, provider: '', upstream: '', reasoningEffort: '', costIn: 0, costOut: 0, costCache: 0, feePercent: 0, costCurrency: 'RUB' });
  modelEdit = models.length - 1;
  renderModels();
  renderSmartPipeline();
});
byId('add-free-model').addEventListener('click', () => {
  freeModels.push({ id: '', displayName: '', active: true, provider: '', upstream: '', reasoningEffort: '', costIn: 0, costOut: 0, costCache: 0, feePercent: 0, costCurrency: 'RUB', tokenLimit: 1000000, resetHours: 24 });
  freeModelEdit = freeModels.length - 1;
  renderModels();
});
byId('check-all').addEventListener('click', async () => {
  const trigger = byId('check-all');
  const state = byId('check-state');
  trigger.disabled = true;
  state.className = 'hint';
  state.textContent = 'Checking, this can take up to a minute...';
  try {
    renderCheck(await api('POST', '/admin/api/check', { text: sampleText }));
    state.textContent = '';
  } catch (error) {
    state.className = 'err';
    state.textContent = error.message;
  } finally {
    trigger.disabled = false;
  }
});
const usd = value => {
  const n = Number(value);
  return (n < 0 ? '-' : '') + '$' + Math.abs(n).toFixed(Math.abs(n) > 0 && Math.abs(n) < 0.01 ? 4 : 2);
};
let topUpUser = '';
let topUpAmount = '';
let topUpNote = '';
let topUpKey = '';
const newKey = () => 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
const tokens = n => Number(n || 0).toLocaleString('en-US');
const sumTokens = (account, field) => (account.byModel || []).reduce((total, row) => total + Number(row[field] || 0), 0);
const USERS_PAGE_SIZE = 25;
let usersFilter = 'all';
let usersTimer = 0;
let usersPage = 0;
function renderUserTable(data) {
  const box = byId('user-table');
  if (!box) { return; }
  const byUser = new Map((data.accounts || []).map(account => [account.userId, account]));
  const online = new Set(data.onlineUsers || []);
  const users = Array.from(new Set([...(data.knownUsers || []), ...byUser.keys()])).sort();
  const filtered = users.filter(userId => usersFilter === 'all' || (usersFilter === 'online') === online.has(userId));
  const pages = Math.max(1, Math.ceil(filtered.length / USERS_PAGE_SIZE));
  usersPage = Math.min(usersPage, pages - 1);
  const filter = el('select', { id: 'users-filter', 'aria-label': 'User status' },
    el('option', { value: 'all' }, 'All'), el('option', { value: 'online' }, 'Online'), el('option', { value: 'offline' }, 'Offline'));
  filter.value = usersFilter;
  filter.addEventListener('change', () => { usersFilter = filter.value; usersPage = 0; renderUserTable(data); });
  const table = el('table', {}, el('thead', {}, el('tr', {}, ...['User', 'Status', 'Balance', 'Held', 'Spent', 'Tokens in', 'Tokens out', 'Chat'].map(name => el('th', {}, name)))));
  const body = el('tbody', {});
  for (const userId of filtered.slice(usersPage * USERS_PAGE_SIZE, (usersPage + 1) * USERS_PAGE_SIZE)) {
    const account = byUser.get(userId) || { balance: '0', reserved: '0', spent: '0', blocked: true };
    const isOnline = online.has(userId);
    body.append(el('tr', {}, el('td', {}, userId), el('td', { class: isOnline ? 'ok' : 'hint' }, isOnline ? 'Online' : 'Offline'),
      el('td', {}, usd(account.balance)), el('td', {}, usd(account.reserved)), el('td', {}, usd(account.spent)),
      el('td', {}, tokens(sumTokens(account, 'promptTokens'))), el('td', {}, tokens(sumTokens(account, 'completionTokens'))),
      el('td', { class: account.blocked ? 'err' : 'ok' }, account.blocked ? 'blocked' : 'active')));
  }
  table.append(body);
  const prev = button('Previous', () => { usersPage--; renderUserTable(data); });
  const next = button('Next', () => { usersPage++; renderUserTable(data); });
  prev.disabled = usersPage === 0;
  next.disabled = usersPage >= pages - 1;
  box.replaceChildren(field('Status', filter), filtered.length ? table : el('div', { class: 'hint' }, 'No users match this filter.'),
    el('div', { class: 'row' }, prev, el('span', { class: 'hint' }, 'Page ' + (usersPage + 1) + ' of ' + pages + ' · ' + filtered.length + ' users'), next));
}
function renderBalances(data) {
  const box = byId('balances');
  if (!box) { return; }
  box.replaceChildren();
  const byUser = new Map((data.accounts || []).map(account => [account.userId, account]));
  const users = Array.from(new Set([...(data.knownUsers || []), ...byUser.keys()])).sort();
  if (!topUpUser && users.length) { topUpUser = users[0]; }
  fillSelect(byId('hist-user'), users, 'All users');
  const select = el('select', {}, ...users.map(userId => el('option', { value: userId }, userId)));
  select.value = topUpUser;
  select.addEventListener('change', () => { topUpUser = select.value; });
  const state = el('span', { class: 'hint' });
  const apply = button('Apply', async () => {
    state.className = 'hint';
    if (!topUpAmount.trim() || !topUpNote.trim()) {
      state.className = 'err';
      state.textContent = 'Amount and a comment are required.';
      return;
    }
    if (!confirm('Change the balance of ' + topUpUser + ' by ' + topUpAmount.trim() + ' USD?\n\nComment: ' + topUpNote.trim() + '\n\nThis is recorded in the history under your name and cannot be removed.')) {
      return;
    }
    state.textContent = 'Applying...';
    try {
      if (!topUpKey) { topUpKey = newKey(); }
      const result = await api('POST', '/admin/api/billing/topup', { userId: topUpUser, amountUsd: topUpAmount.trim(), note: topUpNote.trim(), idempotencyKey: topUpKey });
      topUpAmount = '';
      topUpNote = '';
      topUpKey = '';
      loadHistory();
      await loadBalances();
      byId('balances').append(el('div', { class: 'ok' }, 'Balance of ' + result.userId + ' is now ' + usd(result.balance) + '.'));
    } catch (error) {
      state.className = 'err';
      state.textContent = error.message;
    }
  }, false);
  const amount = input(topUpAmount, value => { topUpAmount = value; }, '10.00 (negative to deduct)');
  const note = input(topUpNote, value => { topUpNote = value; }, 'Comment (required)');
  box.append(el('div', { id: 'user-table' }), el('div', { class: 'grid', style: 'margin-top:12px' },
    field('User', select), field('Amount, USD', amount), field('Comment', note)),
    el('div', { class: 'row', style: 'margin-top:8px' }, apply, state),
    el('div', { class: 'hint' }, 'Chat is blocked at a balance of ' + usd(data.minBalanceUsd || 0) + ' or below.'));
    renderUserTable(data);
    }
    async function loadBalances() {
  try {
    renderBalances(await api('GET', '/admin/api/billing'));
  } catch (error) {
    const box = byId('balances');
    if (box) { box.replaceChildren(el('div', { class: 'err' }, 'Balances are unavailable: ' + error.message)); }
  }
}
loadBalances();
let supportOffset = 0;
function supportButton(label, action) {
  const button = el('button', { type: 'button' }, label);
  button.addEventListener('click', action);
  return button;
}
async function loadSupport() {
  const box = byId('support-list');
  box.replaceChildren(el('div', { class: 'hint' }, 'Loading...'));
  try {
    const data = await api('POST', '/admin/api/support', { action: 'list', offset: supportOffset });
    box.replaceChildren();
    if (!data.threads.length) { box.append(el('div', { class: 'hint' }, 'No reports on this page.')); }
    for (const thread of data.threads) {
      const open = supportButton('Open', () => showSupportThread(thread.id));
      box.append(el('div', { class: 'item' },
        el('strong', {}, thread.title),
        el('div', { class: 'hint' }, thread.userId + ' · ' + thread.status + ' · ' + new Date(thread.updatedAt).toLocaleString()), open));
    }
    if (supportOffset > 0) {
      box.append(supportButton('Previous', () => { supportOffset = Math.max(0, supportOffset - 30); loadSupport(); }));
    }
    if (data.hasMore) {
      box.append(supportButton('Next', () => { supportOffset += 30; loadSupport(); }));
    }
  } catch (error) {
    box.replaceChildren(el('div', { class: 'err' }, 'Reports are unavailable: ' + error.message), supportButton('Retry', loadSupport));
  }
}
async function showSupportThread(id, before = null, newer = []) {
  const box = byId('support-list');
  box.replaceChildren(el('div', { class: 'hint' }, 'Loading...'));
  try {
    const data = await api('POST', '/admin/api/support', { action: 'get', id, before });
    const messages = [...data.messages, ...newer];
    const error = el('div', { class: 'err' });
    const toggle = supportButton(data.thread.status === 'open' ? 'Close report' : 'Reopen report', async () => {
      toggle.disabled = true;
      try {
        await api('POST', '/admin/api/support', { action: 'status', id, status: data.thread.status === 'open' ? 'closed' : 'open' });
        await showSupportThread(id);
      } catch (failure) { error.textContent = failure.message; } finally { toggle.disabled = false; }
    });
    box.replaceChildren(supportButton('Back', loadSupport), el('h2', {}, data.thread.title),
      el('div', { class: 'hint' }, data.thread.userId + ' · ' + data.thread.status), toggle);
    if (data.hasMore && data.messages.length) {
      box.append(supportButton('Older messages', () => showSupportThread(id, data.messages[0].id, messages)));
    }
    for (const message of messages) {
      box.append(el('div', { class: 'item' },
        el('div', { class: 'hint' }, message.authorLogin + ' (' + message.authorRole + ') · ' + new Date(message.createdAt).toLocaleString()),
        el('div', { style: 'white-space:pre-wrap;overflow-wrap:anywhere' }, message.text)));
    }
    if (data.thread.status === 'open') {
      const input = el('textarea', { rows: '4', maxlength: '4000', 'aria-label': 'Reply' });
      const send = supportButton('Reply', async () => {
        if (!input.value.trim()) { error.textContent = 'Enter a message.'; return; }
        send.disabled = true;
        error.textContent = '';
        try {
          await api('POST', '/admin/api/support', { action: 'reply', id, text: input.value });
          await showSupportThread(id);
        } catch (failure) { error.textContent = failure.message; } finally { send.disabled = false; }
      });
      box.append(input, send);
    }
    box.append(error);
  } catch (error) {
    box.replaceChildren(el('div', { class: 'err' }, 'Report is unavailable: ' + error.message), supportButton('Back', loadSupport));
  }
}
if (location.hash === '#support') { loadSupport(); }
window.addEventListener('hashchange', () => { if (location.hash === '#support') { loadSupport(); } });
let historyReady = false;
const actorsSeen = new Set();
const fillSelect = (select, values, all) => {
  const current = select.value;
  select.replaceChildren(el('option', { value: '' }, all), ...Array.from(values).sort().map(v => el('option', { value: v }, v)));
  select.value = current;
};
async function loadHistory() {
  const box = byId('history');
  const user = byId('hist-user');
  const actor = byId('hist-actor');
  try {
    if (!historyReady) {
      historyReady = true;
      user.addEventListener('change', loadHistory);
      actor.addEventListener('change', loadHistory);
    }
    const query = new URLSearchParams();
    if (user.value) { query.set('userId', user.value); }
    if (actor.value) { query.set('actor', actor.value); }
    const data = await api('GET', '/admin/api/billing/history?' + query.toString());
    const entries = data.entries || [];
    entries.forEach(entry => actorsSeen.add(entry.actor));
    fillSelect(actor, actorsSeen, 'All administrators');
    const table = el('table', {}, el('thead', {}, el('tr', {},
      ...['When', 'User', 'Amount', 'Balance after', 'Added by', 'Comment'].map(name => el('th', {}, name)))));
    const body = el('tbody', {});
    for (const entry of entries) {
      body.append(el('tr', {}, el('td', {}, new Date(entry.at).toLocaleString()), el('td', {}, entry.userId),
        el('td', { class: Number(entry.amount) < 0 ? 'err' : 'ok' }, (Number(entry.amount) > 0 ? '+' : '') + usd(entry.amount)),
        el('td', {}, usd(entry.balanceAfter)), el('td', {}, entry.actor || '(unknown)'), el('td', {}, entry.note)));
    }
    table.append(body);
    box.replaceChildren(entries.length ? table : el('div', { class: 'hint' }, 'No operations yet.'));
  } catch (error) {
    box.replaceChildren(el('div', { class: 'err' }, 'History is unavailable: ' + error.message));
  }
}
let blogPage = 1;
let blogEditId = '';
function resetBlog() {
  blogEditId = '';
  ['blog-title', 'blog-summary', 'blog-body'].forEach(id => { byId(id).value = ''; });
  byId('blog-icon').value = 'news';
  byId('blog-save').textContent = 'Publish';
}
async function loadBlog() {
  try {
    const data = await api('POST', '/admin/api/blog', { action: 'list', page: blogPage, limit: 10 });
    byId('blog-page').textContent = 'Page ' + blogPage;
    byId('blog-prev').disabled = blogPage <= 1;
    byId('blog-next').disabled = !data.hasMore;
    byId('blog-list').replaceChildren(...data.posts.map(post => el('div', { class: 'item' },
      el('strong', {}, post.title), el('p', {}, post.summary),
      button('Edit', () => {
        blogEditId = post.id;
        byId('blog-title').value = post.title;
        byId('blog-summary').value = post.summary;
        byId('blog-body').value = post.body;
        byId('blog-icon').value = post.icon;
        byId('blog-save').textContent = 'Save changes';
      }), button('Delete', async () => {
        if (!window.confirm('Delete this post?')) return;
        try {
          await api('POST', '/admin/api/blog', { action: 'delete', id: post.id });
          if (blogEditId === post.id) resetBlog();
          if (data.posts.length === 1 && blogPage > 1) blogPage--;
          await loadBlog();
        } catch (error) { sayInto('blog-msg', error.message, false); }
      }))));
  } catch (error) { sayInto('blog-msg', error.message, false); }
}
byId('blog-prev').addEventListener('click', () => { if (blogPage > 1) { blogPage--; loadBlog(); } });
byId('blog-next').addEventListener('click', () => { blogPage++; loadBlog(); });
byId('blog-reset').addEventListener('click', resetBlog);
byId('blog-generate').addEventListener('click', async () => {
  const control = byId('blog-generate');
  control.disabled = true;
  sayInto('blog-msg', 'Generating draft...', true);
  try {
    const post = await api('POST', '/admin/api/blog', { action: 'generate', prompt: byId('blog-prompt').value, model: byId('blog-model').value });
    byId('blog-title').value = post.title;
    byId('blog-summary').value = post.summary;
    byId('blog-body').value = post.body;
    byId('blog-icon').value = post.icon;
    sayInto('blog-msg', 'Draft ready. Review it before publishing.', true);
  } catch (error) { sayInto('blog-msg', error.message, false); }
  finally { control.disabled = false; }
});
byId('blog-save').addEventListener('click', async () => {
  const control = byId('blog-save');
  control.disabled = true;
  try {
    await api('POST', '/admin/api/blog', { action: 'save', ...(blogEditId ? { id: blogEditId } : {}),
      title: byId('blog-title').value, summary: byId('blog-summary').value, body: byId('blog-body').value, icon: byId('blog-icon').value });
    resetBlog(); blogPage = 1; await loadBlog();
    sayInto('blog-msg', 'Published.', true);
  } catch (error) { sayInto('blog-msg', error.message, false); }
  finally { control.disabled = false; }
});
function showView() {
  const name = location.hash === '#blog' ? 'blog' : location.hash === '#users' ? 'users' : location.hash === '#settings' ? 'settings' : location.hash === '#price' ? 'price' : location.hash === '#finance' ? 'finance' : location.hash === '#models' ? 'models' : location.hash === '#support' ? 'support' : 'router';
  byId('view-blog').hidden = name !== 'blog';
  byId('nav-blog').className = name === 'blog' ? 'active' : '';
  if (name === 'blog') {
    const select = byId('blog-model');
    const chosen = select.value;
    select.replaceChildren(el('option', { value: '' }, 'Smart Pipeline final (saved settings)'),
      ...models.filter(model => model.active !== false).map(model => el('option', { value: model.id }, model.displayName || model.id)));
    select.value = chosen;
    loadBlog();
  }
  byId('view-settings').hidden = name !== 'settings';
  byId('nav-settings').className = name === 'settings' ? 'active' : '';
  byId('view-router').hidden = name !== 'router';
  byId('view-models').hidden = name !== 'models';
  byId('view-price').hidden = name !== 'price';
  byId('view-finance').hidden = name !== 'finance';
  byId('view-users').hidden = name !== 'users';
  byId('view-support').hidden = name !== 'support';
  byId('nav-support').className = name === 'support' ? 'active' : '';
  byId('nav-router').className = name === 'router' ? 'active' : '';
  byId('nav-models').className = name === 'models' ? 'active' : '';
  byId('nav-price').className = name === 'price' ? 'active' : '';
  byId('nav-finance').className = name === 'finance' ? 'active' : '';
  byId('nav-users').className = name === 'users' ? 'active' : '';
  if (name === 'users') {
    loadBalances();
    loadHistory();
    if (!usersTimer) {
      usersTimer = setInterval(() => { if (location.hash === '#users') { loadBalances(); } }, 30000);
    }
  }
  if (name === 'settings') { loadSettings(); }
  if (name === 'price') { renderPrices(); }
}
window.addEventListener('hashchange', showView);
showView();
async function saveConfig(messageId) {
  sayInto(messageId, 'Saving...', true);
  try {
    apply(await api('PUT', '/admin/api/config', buildConfig()));
    sayInto(messageId, 'Saved. The gateway uses the new settings immediately.', true);
  } catch (error) {
    sayInto(messageId, error.message, false);
  }
}
async function loadSettings() {
  try {
    byId('app-version').value = (await api('GET', '/admin/api/app-version')).version;
  } catch (error) {
    sayInto('settings-msg', error.message, false);
  }
}
byId('save-settings').addEventListener('click', async () => {
  sayInto('settings-msg', 'Saving...', true);
  try {
    const saved = await api('PUT', '/admin/api/app-version', { version: byId('app-version').value.trim() });
    byId('app-version').value = saved.version;
    sayInto('settings-msg', 'Saved. Restart the IDE container to show it on the welcome page.', true);
  } catch (error) {
    sayInto('settings-msg', error.message, false);
  }
});
byId('save').addEventListener('click', () => { saveConfig('msg'); });
byId('save-free').addEventListener('click', () => { saveConfig('free-msg'); });
byId('save-price').addEventListener('click', () => { commitPrices(); saveConfig('price-msg'); });
byId('save-finance').addEventListener('click', () => { saveConfig('finance-msg'); });
byId('refresh-prices').addEventListener('click', async () => {
  const button = byId('refresh-prices');
  button.disabled = true;
  sayInto('price-msg', 'Loading prices from providers...', true);
  try {
    const data = await api('POST', '/admin/api/prices', {});
    let updated = 0;
    const notes = [];
    for (const row of data.models || []) {
      const model = models.find(item => item.id === row.id);
      if (!model) { continue; }
      if (row.error || !(row.inPerMillion >= 0) || !(row.outPerMillion >= 0)) {
        notes.push(((model.displayName || '').trim() || model.id) + ': ' + (row.error || 'no price'));
        continue;
      }
      model.priceInText = trimNum(Number(row.inPerMillion));
      model.priceOutText = trimNum(Number(row.outPerMillion));
      applyPriceText(model);
      updated += 1;
    }
    renderPrices();
    const missed = notes.length;
    sayInto('price-msg', 'Loaded prices for ' + updated + ' model' + (updated === 1 ? '' : 's') + '.'
      + (missed ? ' ' + missed + ' left unchanged: ' + notes.join('; ') + '.' : '')
      + ' Save prices to store them.', updated > 0 || missed === 0);
  } catch (error) {
    sayInto('price-msg', error.message, false);
  } finally {
    button.disabled = false;
  }
});

api('GET', '/admin/api/config').then(apply).catch(error => {
  byId('updated').textContent = 'The gateway settings could not be loaded.';
  say(error.message, false);
});
`;
