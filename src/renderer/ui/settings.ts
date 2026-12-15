import { DEFAULT_MODELS, MODEL_SUGGESTIONS, PROVIDERS, type ProviderName, type PublicSettings } from '../../shared/types';
import { api, h, icon, toast } from './dom';

export function openSettings(current: PublicSettings, onSaved: (s: PublicSettings) => void): void {
  const backdrop = h('div', { class: 'modal-backdrop' });
  const close = () => backdrop.remove();
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());

  const provider = h('select', { class: 'input' }, ...PROVIDERS.map((p) => h('option', { value: p.id }, p.label)));
  provider.value = current.provider;
  const model = h('input', { class: 'input', list: 'provider-models', value: current.model, spellcheck: 'false' });
  const models = h('datalist', { id: 'provider-models' });
  const key = h('input', { class: 'input', type: 'password', autocomplete: 'off' });
  const openaiUrl = h('input', { class: 'input mono', value: current.openaiBaseUrl, spellcheck: 'false', placeholder: 'https://api.openai.com/v1' });
  const ollamaUrl = h('input', { class: 'input mono', value: current.ollamaBaseUrl, spellcheck: 'false', placeholder: 'http://localhost:11434' });
  const completionModel = h('input', { class: 'input', list: 'provider-models', value: current.completionModel, spellcheck: 'false', placeholder: 'Same as the chat model' });
  const inline = h('input', { type: 'checkbox' });
  inline.checked = current.inlineCompletions;
  const ssh = h('textarea', { class: 'input mono', rows: 2, spellcheck: 'false', placeholder: 'user@host or user@host:2222, one per line' });
  ssh.value = current.sshHosts.join('\n');
  const urlRow = h('div', {});
  const keyRow = h('div', {});
  const modelHint = h('span', { class: 'form-hint' });
  const concurrency = h('input', { class: 'input', type: 'number', min: 1, max: 16, value: current.concurrency });
  const maxSteps = h('input', { class: 'input', type: 'number', min: 2, max: 60, value: current.maxSteps });
  const maxAttempts = h('input', { class: 'input', type: 'number', min: 1, max: 5, value: current.maxAttempts });
  const isolation = h('select', { class: 'input' }, h('option', { value: 'none' }, 'Directly in the repos'), h('option', { value: 'worktree' }, 'In git worktrees, review before applying'));
  isolation.value = current.isolation;
  const price = current.pricing[current.model];
  const priceIn = h('input', { class: 'input', type: 'number', min: 0, step: 0.01, value: price?.input ?? '' , placeholder: 'USD' });
  const priceOut = h('input', { class: 'input', type: 'number', min: 0, step: 0.01, value: price?.output ?? '', placeholder: 'USD' });
  const priceLabel = h('span', { class: 'mono' }, current.model);
  model.addEventListener('input', () => {
    const p = current.pricing[model.value];
    priceIn.value = p ? String(p.input) : '';
    priceOut.value = p ? String(p.output) : '';
    priceLabel.textContent = model.value;
  });
  const lspTs = h('input', { type: 'checkbox' });
  lspTs.checked = current.lspTypeScript;
  const lspJava = h('input', { class: 'input mono', value: current.lspJavaCommand, placeholder: 'e.g. jdtls -data C:\\jdtls-workspace', spellcheck: 'false' });

  const keyStatus = h('div', { class: 'key-status' });
  const clearKey = h('button', { class: 'btn ghost small' }, icon('trash', 12), 'Remove key');
  const syncProvider = (changed: boolean) => {
    const p = provider.value as ProviderName;
    const info = PROVIDERS.find((x) => x.id === p)!;
    if (changed) {
      model.value = current.models[p] ?? DEFAULT_MODELS[p];
      model.dispatchEvent(new Event('input'));
    }
    models.replaceChildren(...MODEL_SUGGESTIONS[p].map((m) => h('option', { value: m })));
    const has = current.keys[p];
    keyStatus.className = `key-status ${has ? 'ok' : ''}`;
    keyStatus.textContent = (p === 'mock' || p === 'ollama' ? 'No key needed.' : has ? 'A key is stored, encrypted with the OS keychain.' : info.needsKey ? 'No key stored.' : 'No key stored. Local servers usually do not need one.') + (!current.encryptionAvailable ? ' OS encryption is unavailable, so keys cannot be saved on this machine.' : '');
    clearKey.disabled = !has;
    key.placeholder = has ? 'Stored (enter a new key to replace it)' : `Paste a ${info.label} API key`;
    key.disabled = p === 'mock' || p === 'ollama';
    keyRow.replaceChildren(key.disabled ? '' : row('API key', key));
    urlRow.replaceChildren(
      p === 'openai' ? row('Base URL', openaiUrl, 'OpenAI, OpenRouter (https://openrouter.ai/api/v1), LM Studio (http://localhost:1234/v1) or any server with /chat/completions.') : p === 'ollama' ? row('Ollama URL', ollamaUrl, 'Runs locally; pull a model first with "ollama pull <model>".') : '',
    );
    modelHint.textContent = p === 'mock' ? 'The scripted provider ignores the model.' : p === 'anthropic' ? 'Claude model id, for example claude-sonnet-5-5.' : 'Any model id the provider accepts.';
  };
  provider.addEventListener('change', () => syncProvider(true));
  clearKey.addEventListener('click', async () => {
    const s = await api().settings.clearApiKey(provider.value as ProviderName);
    onSaved(s);
    close();
    toast('API key removed');
  });

  function row(label: string, control: Node, hint?: string | Node) {
    return h('label', { class: 'form-row' }, h('span', { class: 'form-label' }, label), control, hint ? (typeof hint === 'string' ? h('span', { class: 'form-hint' }, hint) : hint) : null);
  }
  syncProvider(false);

  const save = h('button', { class: 'btn primary' }, 'Save');
  save.addEventListener('click', async () => {
    try {
      let s = await api().settings.update({
        provider: provider.value as PublicSettings['provider'],
        model: model.value,
        concurrency: Number(concurrency.value),
        maxSteps: Number(maxSteps.value),
        maxAttempts: Number(maxAttempts.value),
        isolation: isolation.value as PublicSettings['isolation'],
        lspTypeScript: lspTs.checked,
        lspJavaCommand: lspJava.value.trim(),
        openaiBaseUrl: openaiUrl.value.trim(),
        ollamaBaseUrl: ollamaUrl.value.trim(),
        completionModel: completionModel.value.trim(),
        inlineCompletions: inline.checked,
        sshHosts: ssh.value.split('\n').map((x) => x.trim()).filter(Boolean),
        pricing:
          priceIn.value !== '' && priceOut.value !== ''
            ? { ...current.pricing, [model.value]: { input: Number(priceIn.value), output: Number(priceOut.value) } }
            : current.pricing,
      });
      if (key.value.trim()) s = await api().settings.setApiKey(key.value, provider.value as ProviderName);
      key.value = '';
      onSaved(s);
      close();
      toast('Settings saved');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  });

  backdrop.append(
    h(
      'div',
      { class: 'modal settings' },
      h('div', { class: 'modal-head' }, h('div', { class: 'modal-title' }, 'Settings'), h('button', { class: 'icon-btn', onclick: close }, icon('close', 14))),
      h('div', { class: 'form-group' }, 'Model provider'),
      row('Provider', provider),
      row('Model', h('div', {}, model, models), modelHint),
      urlRow,
      keyRow,
      h('div', { class: 'key-line' }, keyStatus, clearKey),
      h('div', { class: 'form-group' }, 'Editor assistance'),
      h('label', { class: 'check-row' }, inline, 'Inline completions (ghost text) while typing'),
      row('Completion model', completionModel, 'Optional. A smaller, faster model from the same provider works well here.'),
      row('SSH hosts', ssh, 'Shown when you open a new terminal.'),
      h('div', { class: 'form-group' }, 'Orchestrator'),
      h('div', { class: 'form-grid' }, row('Parallel workers', concurrency), row('Max agent steps', maxSteps), row('Attempts per task', maxAttempts)),
      row('Where agents work', isolation, 'Worktree mode gives each run its own checkout; you review the diff hunk by hunk.'),
      h('div', { class: 'form-grid two' }, row('Input price / 1M tokens', priceIn), row('Output price / 1M tokens', priceOut)),
      h('div', { class: 'form-hint block' }, 'Prices for ', priceLabel, '. The defaults are the published standard rates when this was written; check current pricing and edit them here.'),
      h('div', { class: 'form-group' }, 'Language servers'),
      h('label', { class: 'check-row' }, lspTs, 'TypeScript and JavaScript (bundled tsc --lsp)'),
      row('Java language server command', lspJava, 'Optional. A stdio language server such as Eclipse JDT LS.'),
      h(
        'div',
        { class: 'form-hint block' },
        `Shell commands always ask for approval unless a repo is marked "always". Pre-approved repos: ${current.alwaysAllowShell.length || 'none'}.`,
        current.alwaysAllowShell.length
          ? h(
              'button',
              {
                class: 'link',
                onclick: async () => {
                  onSaved(await api().settings.update({ alwaysAllowShell: [] }));
                  close();
                  toast('Shell approvals reset');
                },
              },
              ' Reset',
            )
          : null,
      ),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn ghost', onclick: close }, 'Cancel'), save),
    ),
  );
  document.body.append(backdrop);
}
