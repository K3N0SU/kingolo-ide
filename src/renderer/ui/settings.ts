import { GEMINI_MODELS, type PublicSettings } from '../../shared/types';
import { api, h, icon, toast } from './dom';

export function openSettings(current: PublicSettings, onSaved: (s: PublicSettings) => void): void {
  const backdrop = h('div', { class: 'modal-backdrop' });
  const close = () => backdrop.remove();
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());

  const provider = h('select', { class: 'input' }, h('option', { value: 'mock' }, 'Mock (scripted, offline)'), h('option', { value: 'gemini' }, 'Google Gemini'));
  provider.value = current.provider;
  const model = h('input', { class: 'input', list: 'gemini-models', value: current.model, spellcheck: 'false' });
  const models = h('datalist', { id: 'gemini-models' }, ...GEMINI_MODELS.map((m) => h('option', { value: m })));
  const key = h('input', { class: 'input', type: 'password', placeholder: current.hasApiKey ? 'Stored (enter a new key to replace it)' : 'Paste a Gemini API key', autocomplete: 'off' });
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

  const keyStatus = h(
    'div',
    { class: `key-status ${current.hasApiKey ? 'ok' : ''}` },
    current.hasApiKey ? 'A key is stored, encrypted with the OS keychain.' : 'No key stored.',
    !current.encryptionAvailable ? ' OS encryption is unavailable, so keys cannot be saved on this machine.' : '',
  );
  const clearKey = h('button', { class: 'btn ghost small', disabled: !current.hasApiKey }, icon('trash', 12), 'Remove key');
  clearKey.addEventListener('click', async () => {
    const s = await api().settings.clearApiKey();
    onSaved(s);
    close();
    toast('API key removed');
  });

  const row = (label: string, control: Node, hint?: string) =>
    h('label', { class: 'form-row' }, h('span', { class: 'form-label' }, label), control, hint ? h('span', { class: 'form-hint' }, hint) : null);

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
        pricing:
          priceIn.value !== '' && priceOut.value !== ''
            ? { ...current.pricing, [model.value]: { input: Number(priceIn.value), output: Number(priceOut.value) } }
            : current.pricing,
      });
      if (key.value.trim()) s = await api().settings.setApiKey(key.value);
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
      row('Model', h('div', {}, model, models), 'Any Gemini model id. Suggestions come from the Gemini API model list.'),
      row('API key', key),
      h('div', { class: 'key-line' }, keyStatus, clearKey),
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
