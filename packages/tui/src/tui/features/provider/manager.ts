import { getKeybindings, Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { truncateToWidth, visibleWidth } from '../../rendering/text.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { sanitizeTuiUrl } from '../../rendering/url.js';
import { Input } from '../../widgets/input.js';
import {
  renderTuiActionHint,
  tuiChalk as chalk,
  tuiColors as colors,
} from '../../theme/runtime.js';
import type {
  McodeProviderApiKey,
  McodeProviderSnapshot,
  McodeProviderTestResult,
  McodeProviderView,
  McodeSaveProviderCandidateInput,
  McodeSaveProviderCandidateResult,
} from '../../../provider/contract.js';
import { TuiProviderEditor } from './editor.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';

/**
 * `/provider` owns the independent Codex connect action and MiniMax credential
 * source. The MiniMax API Key can be replaced and OAuth can start a fresh
 * sign-in. Custom connections are edited through revision-checked candidate saves
 * and deleted here; `/model` only picks models.
 */
type ProviderManagerMode =
  | { readonly kind: 'list' }
  | { readonly kind: 'minimax-key'; readonly replacing: boolean }
  | { readonly kind: 'confirm-delete'; readonly provider: McodeProviderView }
  | { readonly kind: 'keys'; readonly provider: McodeProviderView }
  | {
      readonly kind: 'confirm-key-remove';
      readonly provider: McodeProviderView;
      readonly keyId: string;
    };

export interface TuiProviderManagerOptions {
  snapshot: McodeProviderSnapshot;
  onRefresh(): Promise<McodeProviderSnapshot>;
  onRefreshModels?(provider: McodeProviderView): Promise<number>;
  onTest(providerId: string, modelId?: string): Promise<McodeProviderTestResult>;
  onConnectCodex?(): void;
  onSaveCustom?(input: McodeSaveProviderCandidateInput): Promise<McodeSaveProviderCandidateResult>;
  /** Removes a custom connection with its credentials and models. */
  onDelete?(providerId: string): Promise<void>;
  onSetMiniMaxApiKey(apiKey: string): Promise<void>;
  onSetMiniMaxSource(source: 'token_plan' | 'minimax_api_key'): Promise<void>;
  /** The keys of a provider, in the order the calls try them. */
  onListApiKeys?(providerId: string): Promise<readonly McodeProviderApiKey[]>;
  /** Adds a key to a provider. */
  onAddApiKey?(input: { providerId: string; apiKey: string }): Promise<void>;
  /** Removes a key from a provider. */
  onRemoveApiKey?(input: { providerId: string; keyId: string }): Promise<void>;
  /** Enables or disables a key of a provider. */
  onSetApiKeyEnabled?(input: {
    providerId: string;
    keyId: string;
    enabled: boolean;
  }): Promise<void>;
  /** Labels a key of a provider. */
  onRenameApiKey?(input: { providerId: string; keyId: string; name: string }): Promise<void>;
  /** Tests one key of a provider. */
  onTestApiKey?(input: { providerId: string; keyId: string }): Promise<void>;
  /** Starts the same sign-in flow as `/login`; absent when the host has no auth. */
  onReLogin?(): void;
  onCancel(): void;
  requestRender(): void;
}

export class TuiProviderManager implements Component, Focusable {
  private editor?: TuiProviderEditor;
  private snapshotValue: McodeProviderSnapshot;
  private selectedIndex = 0;
  private mode: ProviderManagerMode = { kind: 'list' };
  private readonly secretInput = new Input({ mask: '•' });
  /** The keys of the provider whose key list is open, and the highlighted one. */
  private keyKeys: readonly McodeProviderApiKey[] = [];
  private keyIndex = 0;
  /** The key list waits for a value: a new key, or a new label. */
  private keyPrompt?:
    | { readonly kind: 'add' }
    | { readonly kind: 'rename'; readonly keyId: string };
  private readonly keySecretInput = new Input({ mask: '•' });
  private readonly keyTextInput = new Input({ prompt: '' });
  private busy = false;
  private status?: { readonly tone: 'info' | 'error'; readonly text: string };
  private _focused = false;
  private disposed = false;

  constructor(private readonly options: TuiProviderManagerOptions) {
    this.snapshotValue = options.snapshot;
    const activeIndex = this.providers().findIndex((provider) => provider.active);
    this.selectedIndex = Math.max(0, activeIndex);
    this.secretInput.onSubmit = (value) => this.submitMiniMaxKey(value);
    this.secretInput.onEscape = () => this.exitMode();
    this.keySecretInput.onSubmit = (value) => void this.submitNewKey(value);
    this.keySecretInput.onEscape = () => this.cancelKeyPrompt();
    this.keyTextInput.onSubmit = (value) => void this.submitKeyName(value);
    this.keyTextInput.onEscape = () => this.cancelKeyPrompt();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.syncFocus();
  }

  handleInput(data: string): void {
    if (this.busy || this.disposed) return;
    if (this.editor) {
      this.editor.handleInput(data);
      return;
    }
    if (this.mode.kind === 'minimax-key') {
      this.secretInput.handleInput(data);
      this.requestRender();
      return;
    }
    if (this.mode.kind === 'keys') {
      this.handleKeyInput(data);
      return;
    }
    if (this.mode.kind === 'confirm-key-remove') {
      // Only an explicit y removes a key.
      if (data.toLowerCase() === 'y') {
        void this.removeConfirmed(this.mode.provider, this.mode.keyId);
      } else this.exitMode();
      return;
    }
    if (this.mode.kind === 'confirm-delete') {
      // Only an explicit y deletes. Enter is the list's "use" key, so a
      // reflexive Enter after a stray d must back out instead of confirming.
      if (data.toLowerCase() === 'y') void this.deleteConfirmed(this.mode.provider);
      else this.exitMode();
      return;
    }
    if (getKeybindings().matches(data, 'tui.select.cancel')) {
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.move(-1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.move(1);
      return;
    }
    if (matchesKey(data, Key.enter)) {
      void this.useSelected();
      return;
    }
    const key = data.toLowerCase();
    if (key === 'r') void this.refreshSelectedModels();
    else if (key === 't') void this.testSelected();
    else if (key === 'e') this.editSelected();
    else if (key === 'd') this.armDelete();
    else if (key === 'k') void this.openKeyList();
    else if (key === ' ') void this.useSelected();
  }

  invalidate(): void {
    this.secretInput.invalidate();
    this.keySecretInput.invalidate();
    this.keyTextInput.invalidate();
    this.editor?.invalidate();
  }

  dispose(): void {
    this.disposed = true;
    this.editor?.dispose();
    this.secretInput.focused = false;
    this.secretInput.setValue('');
    this.keySecretInput.focused = false;
    this.keySecretInput.setValue('');
    this.keyTextInput.focused = false;
    this.keyTextInput.setValue('');
  }

  render(width: number): string[] {
    const safeWidth = Math.max(0, width);
    if (safeWidth === 0) return [];
    if (this.editor) return this.editor.render(safeWidth);
    const lines =
      this.mode.kind === 'minimax-key'
        ? this.renderMiniMaxKey(safeWidth)
        : this.mode.kind === 'confirm-delete'
          ? this.renderDeleteConfirmation(this.mode.provider, safeWidth)
          : this.mode.kind === 'confirm-key-remove'
            ? this.renderKeyRemoveConfirmation(safeWidth)
            : this.mode.kind === 'keys'
              ? this.renderKeyList(safeWidth)
              : this.renderList(safeWidth);
    return lines.map((line) => truncateToWidth(line, safeWidth, chalk.hex(colors.dim)('…')));
  }

  private renderList(width: number): string[] {
    const providers = this.providers();
    const lines = [
      frameTop(width),
      frameRow(
        composeLine(
          chalk.bold.hex(colors.signal)('Providers'),
          chalk.hex(colors.muted)('Model sources and credentials'),
          Math.max(1, width - 4),
        ),
        width,
      ),
      frameRow(
        chalk.hex(colors.dim)('Choose a source or edit a connection; keys stay masked.'),
        width,
      ),
      frameDivider(width),
    ];
    for (const [index, provider] of providers.entries()) {
      const selected = index === this.selectedIndex;
      const sourceInUse = isSelectedSource(provider);
      const label = `${selected ? chalk.bold.hex(colors.signal)('›') : ' '} ${chalk.hex(
        sourceInUse ? colors.signal : colors.text,
      )(`${markerFor(provider)} ${sanitizeTerminalText(provider.name)}`)}`;
      lines.push(
        frameRow(
          composeLine(label, renderTuiActionHint(providerSummary(provider)), width - 4),
          width,
        ),
      );
    }
    const provider = this.selectedProvider();
    if (provider) {
      lines.push(frameDivider(width));
      lines.push(frameRow(renderTuiActionHint(providerDetail(provider)), width));
      if (provider.kind === 'custom') {
        if (provider.baseUrl) {
          lines.push(frameRow(chalk.hex(colors.dim)(sanitizeTuiUrl(provider.baseUrl)), width));
        }
        const models = providerModelList(provider);
        if (models) lines.push(frameRow(chalk.hex(colors.dim)(models), width));
      }
    }
    if (this.status) {
      lines.push(
        frameRow(
          this.status.tone === 'error'
            ? chalk.hex(colors.error)(`! ${this.status.text}`)
            : chalk.hex(colors.accent)(`✓ ${this.status.text}`),
          width,
        ),
      );
    }
    lines.push(
      frameDivider(width),
      frameRow(
        renderTuiActionHint(
          this.busy
            ? 'Working…'
            : '↑↓ move · Space use · r refresh models · e edit · k keys · t test · d delete · Esc close',
        ),
        width,
      ),
      frameRow(
        chalk.hex(colors.dim)('Select a custom connection and press r to fetch its latest models.'),
        width,
      ),
      frameBottom(width),
    );
    return lines;
  }

  private renderMiniMaxKey(width: number): string[] {
    const replacing = this.mode.kind === 'minimax-key' && this.mode.replacing;
    return [
      frameTop(width),
      frameRow(
        chalk.bold.hex(colors.signal)(
          replacing ? 'Replace MiniMax API Key' : 'Configure MiniMax API Key',
        ),
        width,
      ),
      frameRow(
        chalk.hex(colors.muted)(
          replacing
            ? 'The saved key is overwritten once you submit.'
            : 'Saved locally and used instead of Token Plan.',
        ),
        width,
      ),
      frameDivider(width),
      frameRow(this.secretInput.render(Math.max(1, width - 8))[0] ?? '', width),
      ...(this.status ? [frameRow(chalk.hex(colors.error)(`! ${this.status.text}`), width)] : []),
      frameDivider(width),
      frameRow(renderTuiActionHint('Enter save and use · Esc cancel'), width),
      frameBottom(width),
    ];
  }

  private renderDeleteConfirmation(provider: McodeProviderView, width: number): string[] {
    const count = provider.models.length;
    return [
      frameTop(width),
      frameRow(
        chalk.bold.hex(colors.warning)(`Delete ${sanitizeTerminalText(provider.name)}?`),
        width,
      ),
      frameRow(
        chalk.hex(colors.muted)(
          `This removes its saved API Key and all ${count} configured model${count === 1 ? '' : 's'}.`,
        ),
        width,
      ),
      frameDivider(width),
      frameRow(renderTuiActionHint('y delete · any other key cancel'), width),
      frameBottom(width),
    ];
  }

  private providers(): readonly McodeProviderView[] {
    return this.snapshotValue.providers;
  }

  private selectedProvider(): McodeProviderView | undefined {
    return this.providers()[this.selectedIndex];
  }

  private move(delta: number): void {
    this.selectedIndex = Math.max(
      0,
      Math.min(this.providers().length - 1, this.selectedIndex + delta),
    );
    this.status = undefined;
    this.requestRender();
  }

  private async refreshSelectedModels(): Promise<void> {
    const provider = this.selectedProvider();
    const refreshModels = this.options.onRefreshModels;
    if (!provider || provider.kind !== 'custom' || provider.readOnly || !refreshModels) {
      this.status = { tone: 'info', text: 'Select a custom connection to refresh its models.' };
      this.requestRender();
      return;
    }
    await this.perform(async () => {
      const count = await refreshModels(provider);
      try {
        await this.refresh(
          count
            ? `Added ${count} new model(s). Choose one with /model.`
            : 'Models are already up to date.',
        );
      } catch {
        this.setStatus(
          'Models were refreshed, but the list could not be reloaded. Reopen /provider.',
          'error',
        );
      }
    });
  }

  /** Custom rows open an editor; selecting them never silently changes credentials. */
  private async useSelected(): Promise<void> {
    const provider = this.selectedProvider();
    if (!provider) return;
    if (provider.kind === 'codex-oauth') {
      await this.connectCodex(provider);
      return;
    }
    if (provider.kind === 'minimax-oauth') {
      await this.setMiniMaxSource('token_plan');
      return;
    }
    if (provider.kind === 'minimax-api-key') {
      if (!provider.hasApiKey) {
        this.startMiniMaxKey();
        return;
      }
      await this.setMiniMaxSource('minimax_api_key');
      return;
    }
    this.editSelected();
  }

  /**
   * `e` edits the credential behind the highlighted MiniMax row. OAuth has no
   * local secret to type, so it hands off to the same sign-in flow as
   * `/login`; the API Key row opens the masked input, replacing any saved key.
   */
  private editSelected(): void {
    const provider = this.selectedProvider();
    if (!provider) return;
    if (provider.kind === 'minimax-api-key') {
      this.startMiniMaxKey(provider.hasApiKey);
      return;
    }
    if (provider.kind === 'minimax-oauth') {
      if (!this.options.onReLogin) {
        this.setStatus('MiniMax sign-in is unavailable in this host.', 'error');
        return;
      }
      this.options.onReLogin();
      return;
    }
    if (provider.kind === 'codex-oauth') {
      this.setStatus('Use Enter or Space on the Codex row to start sign-in.', 'info');
      return;
    }
    if (provider.readOnly || !this.options.onSaveCustom) {
      this.setStatus('This connection cannot be edited in this host.', 'info');
      return;
    }
    if (!provider.configRevision || !provider.baseUrl) {
      this.setStatus('Connection details are stale. Reopen /provider.', 'error');
      return;
    }
    this.editor = new TuiProviderEditor({
      provider,
      onSave: this.options.onSaveCustom,
      onSaved: (keyChanged) => {
        this.closeEditor();
        void this.perform(
          () =>
            this.refresh(
              keyChanged
                ? 'Connection saved. All its models now use the new API Key.'
                : 'Connection changes saved.',
            ),
          {
            summary: 'Connection saved, but the list could not refresh.',
            nextStep: 'Reopen /provider.',
          },
        );
      },
      onCancel: () => this.closeEditor(),
      requestRender: () => this.requestRender(),
    });
    this.syncFocus();
    this.requestRender();
  }

  private armDelete(): void {
    const provider = this.selectedProvider();
    if (!provider) return;
    if (provider.kind !== 'custom' || provider.readOnly) {
      this.setStatus('Only custom connections can be deleted.', 'info');
      return;
    }
    if (!this.options.onDelete) {
      this.setStatus('This connection cannot be deleted in this host.', 'info');
      return;
    }
    this.mode = { kind: 'confirm-delete', provider };
    this.status = undefined;
    this.requestRender();
  }

  private async deleteConfirmed(provider: McodeProviderView): Promise<void> {
    const onDelete = this.options.onDelete;
    this.mode = { kind: 'list' };
    if (!onDelete) return;
    const count = provider.models.length;
    let deleted = false;
    await this.perform(
      async () => {
        await onDelete(provider.providerId);
        deleted = true;
      },
      {
        summary: `Couldn't delete ${provider.name}.`,
        nextStep: 'The connection and its models are unchanged.',
      },
    );
    if (!deleted || this.disposed) return;
    // A failed reload must not claim the deletion failed: the credentials and
    // models are already gone, only the list is stale.
    await this.perform(
      () =>
        this.refresh(`Deleted ${provider.name} and its ${count} model${count === 1 ? '' : 's'}.`),
      {
        summary: `Deleted ${provider.name}, but the list could not refresh.`,
        nextStep: 'Reopen /provider.',
      },
    );
  }

  private closeEditor(): void {
    this.editor?.dispose();
    this.editor = undefined;
    this.syncFocus();
    this.requestRender();
  }

  private async connectCodex(provider: McodeProviderView): Promise<void> {
    const state = provider.status?.state;
    if (state === 'connected') {
      this.setStatus('OpenAI Codex is already connected.', 'info');
      return;
    }
    if (!this.options.onConnectCodex) {
      this.setStatus('Codex sign-in is unavailable in this host.', 'error');
      return;
    }
    this.options.onConnectCodex();
  }

  private startMiniMaxKey(replacing = false): void {
    this.mode = { kind: 'minimax-key', replacing };
    this.status = undefined;
    this.secretInput.setValue('');
    this.secretInput.moveCursorToEnd();
    this.syncFocus();
    this.requestRender();
  }

  private submitMiniMaxKey(value: string): void {
    if (this.mode.kind !== 'minimax-key') return;
    const replacing = this.mode.replacing;
    if (!value.trim()) {
      this.setStatus('API key is required.', 'error');
      return;
    }
    void this.perform(async () => {
      await this.options.onSetMiniMaxApiKey(value.trim());
      if (this.disposed) return;
      await this.refresh(
        replacing
          ? 'MiniMax API Key replaced and selected.'
          : 'MiniMax API Key saved and selected.',
      );
      if (this.disposed) return;
      this.mode = { kind: 'list' };
    });
  }

  private async testSelected(): Promise<void> {
    const provider = this.selectedProvider();
    if (!provider) return;
    if (provider.kind === 'codex-oauth') {
      this.setStatus('Codex OAuth connectivity is managed by its sign-in flow.', 'info');
      return;
    }
    if (provider.kind === 'minimax-oauth') {
      this.setStatus('MiniMax OAuth sign-in and connectivity are managed by /login.', 'info');
      return;
    }
    await this.perform(async () => {
      const result = await this.options.onTest(provider.providerId);
      if (this.disposed) return;
      await this.refresh(
        result.success
          ? `${provider.name} connection is available.`
          : formatTuiActionFailure(result.status.lastErrorMessage ?? result.status.state, {
              summary: `${provider.name} connection test failed.`,
              nextStep: 'Check the URL, credentials, and model ID, then retry.',
            }),
        result.success ? 'info' : 'error',
      );
    });
  }

  private async setMiniMaxSource(source: 'token_plan' | 'minimax_api_key'): Promise<void> {
    await this.perform(async () => {
      await this.options.onSetMiniMaxSource(source);
      if (this.disposed) return;
      await this.refresh(
        source === 'token_plan' ? 'Using MiniMax Token Plan.' : 'Using MiniMax API Key.',
      );
    });
  }

  private async refresh(message: string, tone: 'info' | 'error' = 'info'): Promise<void> {
    const snapshot = await this.options.onRefresh();
    if (this.disposed) return;
    this.snapshotValue = snapshot;
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.providers().length - 1));
    this.setStatus(message, tone);
  }

  private async perform(
    operation: () => Promise<void>,
    failure: { readonly summary: string; readonly nextStep: string } = {
      summary: 'The provider source was not changed.',
      nextStep: 'Retry, or manage providers in Settings.',
    },
  ): Promise<void> {
    this.busy = true;
    this.status = undefined;
    this.requestRender();
    try {
      await operation();
    } catch (error) {
      if (this.disposed) return;
      this.setStatus(
        formatTuiActionFailure(error, {
          summary: failure.summary,
          nextStep: failure.nextStep,
        }),
        'error',
      );
    } finally {
      if (!this.disposed) {
        this.busy = false;
        this.syncFocus();
        this.requestRender();
      }
    }
  }

  /** Opens the key list of the selected provider. */
  private async openKeyList(): Promise<void> {
    const provider = this.selectedProvider();
    if (!provider) return;
    if (provider.kind === 'codex-oauth' || provider.kind === 'minimax-oauth') {
      this.setStatus('This source signs in; it has no API keys to manage.', 'info');
      return;
    }
    const onListApiKeys = this.options.onListApiKeys;
    if (!onListApiKeys) {
      this.setStatus('API keys cannot be managed in this host.', 'info');
      return;
    }
    await this.perform(async () => {
      const keys = await onListApiKeys(provider.providerId);
      if (this.disposed) return;
      this.keyKeys = keys;
      this.keyIndex = 0;
      this.mode = { kind: 'keys', provider };
      this.status = undefined;
    });
  }

  private handleKeyInput(data: string): void {
    if (this.keyPrompt) {
      (this.keyPrompt.kind === 'add' ? this.keySecretInput : this.keyTextInput).handleInput(data);
      this.requestRender();
      return;
    }
    if (getKeybindings().matches(data, 'tui.select.cancel')) {
      this.exitMode();
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.moveKey(-1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.moveKey(1);
      return;
    }
    const key = data.toLowerCase();
    if (key === 'a') this.startAddKey();
    else if (key === 'n') this.startRenameKey();
    else if (key === 'd') void this.toggleKeyEnabled();
    else if (key === 'x') this.armKeyRemove();
    else if (key === 't') void this.testKey();
  }

  private moveKey(delta: number): void {
    this.keyIndex = Math.max(0, Math.min(this.keyKeys.length - 1, this.keyIndex + delta));
    this.status = undefined;
    this.requestRender();
  }

  private selectedKey(): McodeProviderApiKey | undefined {
    return this.keyKeys[this.keyIndex];
  }

  private startAddKey(): void {
    if (!this.options.onAddApiKey) {
      this.setStatus('API keys cannot be managed in this host.', 'info');
      return;
    }
    this.keyPrompt = { kind: 'add' };
    this.keySecretInput.setValue('');
    this.keySecretInput.moveCursorToEnd();
    this.status = undefined;
    this.syncFocus();
    this.requestRender();
  }

  private startRenameKey(): void {
    const key = this.selectedKey();
    if (!key) {
      this.setStatus('There is no key to rename.', 'info');
      return;
    }
    if (!this.options.onRenameApiKey) {
      this.setStatus('API keys cannot be managed in this host.', 'info');
      return;
    }
    this.keyPrompt = { kind: 'rename', keyId: key.id };
    this.keyTextInput.setValue(key.name ?? '');
    this.keyTextInput.moveCursorToEnd();
    this.status = undefined;
    this.syncFocus();
    this.requestRender();
  }

  private cancelKeyPrompt(): void {
    this.keyPrompt = undefined;
    this.keySecretInput.setValue('');
    this.keyTextInput.setValue('');
    this.syncFocus();
    this.requestRender();
  }

  private async submitNewKey(value: string): Promise<void> {
    const mode = this.mode;
    const prompt = this.keyPrompt;
    if (mode.kind !== 'keys' || prompt?.kind !== 'add') return;
    const onAddApiKey = this.options.onAddApiKey;
    if (!onAddApiKey) return;
    const apiKey = value.trim();
    if (!apiKey) {
      this.setStatus('API key is required.', 'error');
      return;
    }
    this.cancelKeyPrompt();
    await this.perform(async () => {
      await onAddApiKey({ providerId: mode.provider.providerId, apiKey });
      if (this.disposed) return;
      await this.reloadKeys(mode.provider, 'API key added.');
    });
  }

  private async submitKeyName(value: string): Promise<void> {
    const mode = this.mode;
    const prompt = this.keyPrompt;
    if (mode.kind !== 'keys' || prompt?.kind !== 'rename') return;
    const onRenameApiKey = this.options.onRenameApiKey;
    if (!onRenameApiKey) return;
    this.cancelKeyPrompt();
    await this.perform(async () => {
      await onRenameApiKey({
        providerId: mode.provider.providerId,
        keyId: prompt.keyId,
        name: value.trim(),
      });
      if (this.disposed) return;
      await this.reloadKeys(mode.provider, 'API key renamed.');
    });
  }

  /** Re-reads the key list of the open provider and keeps the highlight in range. */
  private async reloadKeys(provider: McodeProviderView, message: string): Promise<void> {
    const onListApiKeys = this.options.onListApiKeys;
    if (!onListApiKeys) return;
    const keys = await onListApiKeys(provider.providerId);
    if (this.disposed) return;
    this.keyKeys = keys;
    this.keyIndex = Math.min(this.keyIndex, Math.max(0, keys.length - 1));
    this.mode = { kind: 'keys', provider };
    this.setStatus(message, 'info');
  }

  private async toggleKeyEnabled(): Promise<void> {
    const mode = this.mode;
    if (mode.kind !== 'keys') return;
    const key = this.selectedKey();
    const onSetApiKeyEnabled = this.options.onSetApiKeyEnabled;
    if (!key) {
      this.setStatus('There is no key to change.', 'info');
      return;
    }
    if (!onSetApiKeyEnabled) {
      this.setStatus('API keys cannot be managed in this host.', 'info');
      return;
    }
    await this.perform(async () => {
      await onSetApiKeyEnabled({
        providerId: mode.provider.providerId,
        keyId: key.id,
        enabled: !key.enabled,
      });
      if (this.disposed) return;
      await this.reloadKeys(
        mode.provider,
        key.enabled ? 'API key disabled.' : 'API key enabled.',
      );
    });
  }

  private async testKey(): Promise<void> {
    const mode = this.mode;
    if (mode.kind !== 'keys') return;
    const key = this.selectedKey();
    const onTestApiKey = this.options.onTestApiKey;
    if (!key) {
      this.setStatus('There is no key to test.', 'info');
      return;
    }
    if (!onTestApiKey) {
      this.setStatus('API keys cannot be tested in this host.', 'info');
      return;
    }
    await this.perform(async () => {
      await onTestApiKey({ providerId: mode.provider.providerId, keyId: key.id });
      if (this.disposed) return;
      await this.reloadKeys(mode.provider, 'API key tested.');
    });
  }

  private armKeyRemove(): void {
    const mode = this.mode;
    if (mode.kind !== 'keys') return;
    const key = this.selectedKey();
    if (!key) {
      this.setStatus('There is no key to remove.', 'info');
      return;
    }
    if (!this.options.onRemoveApiKey) {
      this.setStatus('API keys cannot be managed in this host.', 'info');
      return;
    }
    this.mode = { kind: 'confirm-key-remove', provider: mode.provider, keyId: key.id };
    this.status = undefined;
    this.requestRender();
  }

  private async removeConfirmed(provider: McodeProviderView, keyId: string): Promise<void> {
    const onRemoveApiKey = this.options.onRemoveApiKey;
    this.mode = { kind: 'keys', provider };
    if (!onRemoveApiKey) return;
    await this.perform(async () => {
      await onRemoveApiKey({ providerId: provider.providerId, keyId });
      if (this.disposed) return;
      await this.reloadKeys(provider, 'API key removed.');
    });
  }

  private renderKeyList(width: number): string[] {
    const mode = this.mode;
    if (mode.kind !== 'keys') return [];
    const lines = [
      frameTop(width),
      frameRow(
        chalk.bold.hex(colors.signal)(`API keys · ${sanitizeTerminalText(mode.provider.name)}`),
        width,
      ),
      frameRow(
        chalk.hex(colors.muted)('Calls rotate between the enabled keys; a resting key waits.'),
        width,
      ),
      frameDivider(width),
    ];
    if (this.keyKeys.length === 0) {
      lines.push(frameRow(chalk.hex(colors.dim)('No API keys saved.'), width));
    }
    for (const [index, key] of this.keyKeys.entries()) {
      const selected = index === this.keyIndex;
      const label = key.name ?? key.masked;
      const state = key.enabled ? 'enabled' : 'disabled';
      const rest =
        key.rest && key.rest.until > Date.now()
          ? ` resting ${key.rest.reason} until ${new Date(key.rest.until).toISOString()}`
          : '';
      const probe = key.lastProbe ? (key.lastProbe.ok ? ' ✓' : ' ✗') : '';
      const marker = selected ? chalk.bold.hex(colors.signal)('›') : ' ';
      lines.push(
        frameRow(
          `${marker} ${sanitizeTerminalText(label)} · ${state}${rest}${probe}`,
          width,
        ),
      );
    }
    lines.push(frameDivider(width));
    if (this.keyPrompt?.kind === 'add') {
      lines.push(frameRow(this.keySecretInput.render(Math.max(1, width - 8))[0] ?? '', width));
    } else if (this.keyPrompt?.kind === 'rename') {
      lines.push(frameRow(this.keyTextInput.render(Math.max(1, width - 8))[0] ?? '', width));
    }
    if (this.status) {
      lines.push(
        frameRow(
          this.status.tone === 'error'
            ? chalk.hex(colors.error)(`! ${this.status.text}`)
            : chalk.hex(colors.accent)(`✓ ${this.status.text}`),
          width,
        ),
      );
    }
    lines.push(
      frameDivider(width),
      frameRow(
        renderTuiActionHint(
          this.keyPrompt
            ? 'Enter confirm · Esc cancel'
            : '↑↓ move · a add · d enable/disable · x remove · t test · n rename · Esc back',
        ),
        width,
      ),
      frameBottom(width),
    );
    return lines;
  }

  private renderKeyRemoveConfirmation(width: number): string[] {
    const mode = this.mode;
    if (mode.kind !== 'confirm-key-remove') return [];
    const key = this.keyKeys.find((entry) => entry.id === mode.keyId);
    return [
      frameTop(width),
      frameRow(chalk.bold.hex(colors.warning)('Remove this API key?'), width),
      frameRow(
        chalk.hex(colors.muted)(sanitizeTerminalText(key?.name ?? key?.masked ?? mode.keyId)),
        width,
      ),
      frameDivider(width),
      frameRow(renderTuiActionHint('y remove · any other key cancel'), width),
      frameBottom(width),
    ];
  }
  private exitMode(): void {
    this.mode = { kind: 'list' };
    this.keyPrompt = undefined;
    this.keySecretInput.setValue('');
    this.keyTextInput.setValue('');
    this.status = undefined;
    this.syncFocus();
    this.requestRender();
  }

  private setStatus(text: string, tone: 'info' | 'error'): void {
    this.status = { text: sanitizeTerminalText(text), tone };
    this.requestRender();
  }

  private syncFocus(): void {
    this.secretInput.focused = this._focused && this.mode.kind === 'minimax-key' && !this.editor;
    const prompt = this.mode.kind === 'keys' ? this.keyPrompt : undefined;
    this.keySecretInput.focused = this._focused && prompt?.kind === 'add';
    this.keyTextInput.focused = this._focused && prompt?.kind === 'rename';
    if (this.editor) this.editor.focused = this._focused;
  }

  private requestRender(): void {
    if (!this.disposed) this.options.requestRender();
  }
}

/**
 * `●` answers one question only: which MiniMax credential source is in use.
 * A custom provider holding the selected model is a different fact, so it
 * never claims the glyph — rendering both made two rows look simultaneously
 * selected.
 */
function isSelectedSource(provider: McodeProviderView): boolean {
  return (
    (provider.kind === 'minimax-oauth' || provider.kind === 'minimax-api-key') && provider.active
  );
}

function markerFor(provider: McodeProviderView): string {
  if (provider.kind === 'codex-oauth') {
    return provider.status?.state === 'connected' ? '✓' : '○';
  }
  if (provider.kind === 'custom') return provider.enabled ? '○' : '–';
  return provider.active ? '●' : '○';
}

function providerModelList(provider: McodeProviderView): string | undefined {
  if (provider.models.length === 0) return undefined;
  return sanitizeTerminalText(
    provider.models.map((model) => model.displayName ?? model.modelId).join(', '),
  );
}

function providerDetail(provider: McodeProviderView): string {
  if (provider.kind === 'codex-oauth') {
    if (provider.status?.state === 'connected') return 'Connected with OpenAI OAuth';
    if (provider.status?.state === 'pending') {
      return 'Sign-in pending · Enter or Space to continue';
    }
    if (provider.status?.state === 'failed') {
      return `${provider.status.lastErrorMessage ?? 'Sign-in failed'} · Enter or Space to retry`;
    }
    return 'Not connected · Enter or Space to connect';
  }
  if (provider.kind === 'minimax-oauth') {
    return 'Sign-in managed by /login · Space to use · e to sign in again';
  }
  if (provider.kind === 'minimax-api-key') {
    if (provider.apiKeys && provider.apiKeys.length > 1) {
      return `${providerKeys(provider)} · Space to use · k to manage · e to replace`;
    }
    return provider.hasApiKey
      ? `${provider.maskedApiKey ?? 'key saved'} · Space to use · e to replace`
      : 'No API key saved · Space or e to add one';
  }
  return [
    provider.enabled ? 'Enabled' : 'Disabled',
    provider.apiFormat ?? 'anthropic-messages',
    providerKeys(provider),
    `${provider.models.length} model${provider.models.length === 1 ? '' : 's'}`,
  ].join(' · ');
}

/** The saved key, or how many keys there are and how many rest. */
function providerKeys(provider: McodeProviderView, nowMs = Date.now()): string {
  const keys = provider.apiKeys;
  if (!keys || keys.length < 2)
    return provider.hasApiKey ? (provider.maskedApiKey ?? 'key saved') : 'no key';
  const resting = keys.filter((key) => key.enabled && key.rest && key.rest.until > nowMs).length;
  return `${keys.length} API keys${resting ? ` (${resting} resting)` : ''}`;
}

function providerSummary(provider: McodeProviderView): string {
  if (provider.kind === 'codex-oauth') {
    if (provider.status?.state === 'connected') return 'Connected';
    if (provider.status?.state === 'pending') return 'Waiting for sign-in';
    if (provider.status?.state === 'failed') return 'Sign-in failed';
    return 'Not connected';
  }
  if (provider.kind === 'minimax-oauth') {
    return provider.active ? 'Active · Token Plan' : 'Token Plan';
  }
  if (provider.kind === 'minimax-api-key') {
    return provider.hasApiKey
      ? provider.active
        ? 'Active · Key saved'
        : 'Key saved'
      : 'Not configured';
  }
  return `${provider.enabled ? 'Enabled' : 'Disabled'} · ${provider.models.length} model${provider.models.length === 1 ? '' : 's'}`;
}

function composeLine(left: string, right: string, width: number): string {
  const gap = width - visibleWidth(left) - visibleWidth(right);
  return gap >= 2 ? `${left}${' '.repeat(gap)}${right}` : truncateToWidth(left, width, '…');
}

function frameTop(width: number): string {
  if (width < 2) return '─'.repeat(Math.max(0, width));
  return chalk.hex(colors.line)(`╭${'─'.repeat(Math.max(0, width - 2))}╮`);
}

function frameDivider(width: number): string {
  if (width < 2) return '─'.repeat(Math.max(0, width));
  return chalk.hex(colors.line)(`├${'─'.repeat(Math.max(0, width - 2))}┤`);
}

function frameBottom(width: number): string {
  if (width < 2) return '─'.repeat(Math.max(0, width));
  return chalk.hex(colors.line)(`╰${'─'.repeat(Math.max(0, width - 2))}╯`);
}

function frameRow(content: string, width: number): string {
  if (width < 4) return truncateToWidth(content, width, '…');
  const innerWidth = width - 4;
  const fitted = truncateToWidth(content, innerWidth, '…');
  return `${chalk.hex(colors.line)('│')} ${fitted}${' '.repeat(
    Math.max(0, innerWidth - visibleWidth(fitted)),
  )} ${chalk.hex(colors.line)('│')}`;
}
