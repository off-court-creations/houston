import { spawn, spawnSync } from 'node:child_process';
import process from 'node:process';
import { setEnabled as setColorEnabled } from './colors.js';

type TextOptions = {
  defaultValue?: string;
  required?: boolean;
  allowEmpty?: boolean;
  placeholder?: string;
  validate?: (value: string) => string | null;
};

type Choice = { label: string; value: string };

type SelectOptions = {
  defaultValue?: string;
  allowCustom?: boolean;
  allowNone?: boolean;
};

type MultiSelectOptions = {
  defaultValue?: string[];
  required?: boolean;
  allowEmpty?: boolean;
};

type SpinnerHandle = {
  start(text: string): Promise<void>;
  stop(text?: string): void;
  stopWithError(text?: string): void;
};

export type PromptDriver = {
  text: (question: string, opts: TextOptions) => Promise<string>;
  secret: (question: string, opts: { allowEmpty?: boolean }) => Promise<string>;
  confirm: (question: string, defaultValue: boolean) => Promise<boolean>;
  select: (question: string, choices: Choice[], opts: { defaultValue?: string; useFilter?: boolean }) => Promise<string | undefined>;
  multiSelect: (
    question: string,
    choices: Choice[],
    opts: { defaultValues?: string[]; useFilter?: boolean },
  ) => Promise<string[]>;
  intro?: (message: string) => Promise<void>;
  outro?: (message: string) => Promise<void>;
  spinner: () => SpinnerHandle;
};

const SELECT_THRESHOLD = 40;
const MULTI_THRESHOLD = 30;

const palette = {
  accent: '#0ea5e9',
  success: '#22c55e',
  danger: '#ef4444',
  muted: '#94a3b8',
  text: '#e5e7eb',
};

const gumUiEnv: Record<string, string> = {
  GUM_CHOOSE_SHOW_HELP: '0',
  GUM_FILTER_SHOW_HELP: '0',
  GUM_INPUT_SHOW_HELP: '0',
  GUM_CONFIRM_SHOW_HELP: '0',
  GUM_CHOOSE_CURSOR_FOREGROUND: palette.accent,
  GUM_CHOOSE_SELECTED_FOREGROUND: palette.accent,
  GUM_CHOOSE_HEADER_FOREGROUND: palette.muted,
  GUM_FILTER_INDICATOR_FOREGROUND: palette.accent,
  GUM_FILTER_SELECTED_PREFIX_FOREGROUND: palette.accent,
  GUM_FILTER_HEADER_FOREGROUND: palette.muted,
  GUM_INPUT_PROMPT_FOREGROUND: palette.accent,
  GUM_INPUT_CURSOR_FOREGROUND: palette.accent,
  GUM_INPUT_PLACEHOLDER_FOREGROUND: palette.muted,
  GUM_CONFIRM_PROMPT_FOREGROUND: palette.accent,
  GUM_CONFIRM_SELECTED_BACKGROUND: palette.accent,
  GUM_CONFIRM_SELECTED_FOREGROUND: '#0b1221',
};

let gumChecked: boolean | null = null;

type GumResult = { code: number; stdout: string; signal: NodeJS.Signals | null };

function ensureGum(): void {
  if (gumChecked) return;
  const res = spawnSync('gum', ['--version'], { stdio: 'ignore' });
  if (res.status !== 0) {
    gumChecked = false;
    throw new Error('Houston now requires the `gum` CLI for interactive prompts. Install it from https://github.com/charmbracelet/gum.');
  }
  gumChecked = true;
}

async function runGum(args: string[], env: Record<string, string> = {}): Promise<GumResult> {
  ensureGum();
  return await new Promise((resolve, reject) => {
    const child = spawn('gum', args, {
      stdio: ['inherit', 'pipe', 'inherit'],
      env: { ...process.env, ...gumUiEnv, ...env },
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({ code: code ?? 0, stdout, signal });
    });
  });
}

function exitIfAborted(result: GumResult): void {
  if (result.signal === 'SIGINT' || result.code === 130) {
    process.exit(130);
  }
}

export function canPrompt(): boolean {
  return (
    process.env.HOUSTON_NO_INTERACTIVE !== '1' &&
    (((process.stdin as any).isTTY && (process.stdout as any).isTTY) || process.env.HOUSTON_FORCE_INTERACTIVE === '1')
  );
}

function buildChoiceDisplays(choices: Choice[]): { displays: string[]; map: Map<string, string> } {
  const displays: string[] = [];
  const map = new Map<string, string>();
  const seen = new Set<string>();
  choices.forEach((choice, idx) => {
    let display = choice.label;
    if (seen.has(display)) {
      display = `${choice.label} — ${choice.value}`;
    }
    if (seen.has(display)) {
      display = `${choice.label} [${idx + 1}]`;
    }
    seen.add(display);
    displays.push(display);
    map.set(display, choice.value);
  });
  return { displays, map };
}

async function renderPanel(message: string, tone: 'accent' | 'success' | 'danger' | 'muted' = 'accent'): Promise<void> {
  if (!message) return;
  if (!canPrompt()) {
    console.log(message);
    return;
  }
  const border = tone === 'success' ? palette.success : tone === 'danger' ? palette.danger : tone === 'muted' ? palette.muted : palette.accent;
  await runGum(
    [
      'style',
      '--border',
      'rounded',
      '--border-foreground',
      border,
      '--padding',
      '1 2',
      '--margin',
      '0 0',
      '--align',
      'left',
      '--foreground',
      palette.text,
      '--bold',
      message,
    ],
    { GUM_STYLE_BORDER_FOREGROUND: border },
  );
}

async function renderValidation(message: string): Promise<void> {
  await renderPanel(`✖ ${message}`, 'danger');
}

async function renderStatus(message: string, tone: 'accent' | 'success' | 'danger' = 'accent'): Promise<void> {
  await runGum(
    [
      'style',
      '--border',
      'rounded',
      '--border-foreground',
      tone === 'success' ? palette.success : tone === 'danger' ? palette.danger : palette.accent,
      '--padding',
      '0 1',
      '--foreground',
      palette.text,
      message,
    ],
  );
}

function createStatusSpinner(): SpinnerHandle {
  let current: string | null = null;
  return {
    async start(text: string) {
      current = text;
      if (canPrompt()) {
        await renderStatus(`… ${text}`, 'accent');
      } else {
        console.log(text);
      }
    },
    stop(text?: string) {
      const msg = text ?? current;
      if (!msg) return;
      if (canPrompt()) {
        void renderStatus(`✔ ${msg}`, 'success');
      } else {
        console.log(msg);
      }
      current = null;
    },
    stopWithError(text?: string) {
      const msg = text ?? current ?? 'Failed';
      if (canPrompt()) {
        void renderStatus(`✖ ${msg}`, 'danger');
      } else {
        console.log(msg);
      }
      current = null;
    },
  };
}

function createGumDriver(): PromptDriver {
  return {
    async text(question, opts) {
      const args = ['input', '--prompt', '› ', '--header', question];
      if (opts.placeholder) args.push('--placeholder', opts.placeholder);
      if (opts.defaultValue) args.push('--value', opts.defaultValue);
      const res = await runGum(args);
      exitIfAborted(res);
      return res.stdout.trimEnd();
    },
    async secret(question, opts) {
      const args = ['input', '--prompt', '● ', '--password', '--header', question];
      if (opts.allowEmpty) args.push('--width', '0');
      const res = await runGum(args);
      exitIfAborted(res);
      return res.stdout.trimEnd();
    },
    async confirm(question, defaultValue) {
      const args = ['confirm', question];
      if (defaultValue) args.push('--default');
      const res = await runGum(args);
      exitIfAborted(res);
      return res.code === 0;
    },
    async select(question, choices, opts) {
      if (choices.length === 0) return undefined;
      const { displays, map } = buildChoiceDisplays(choices);
      const defaultIndex = opts.defaultValue ? choices.findIndex((c) => c.value === opts.defaultValue) : -1;
      const selectedDisplay = defaultIndex >= 0 ? displays[defaultIndex] : undefined;
      const useFilter = opts.useFilter ?? choices.length > SELECT_THRESHOLD;
      const base = useFilter
        ? ['filter', '--limit', '1', '--header', question, '--prompt', '› ', '--placeholder', 'Type to filter']
        : [
            'choose',
            '--cursor',
            '› ',
            '--cursor-prefix',
            '› ',
            '--selected-prefix',
            '◆ ',
            '--unselected-prefix',
            '  ',
            '--height',
            Math.min(12, choices.length + 2).toString(),
            '--header',
            question,
            '--select-if-one',
          ];
      if (selectedDisplay) {
        base.push('--selected', selectedDisplay);
      }
      const res = await runGum([...base, '--', ...displays]);
      exitIfAborted(res);
      const selection = res.stdout.trim().split('\n').find(Boolean);
      if (!selection) return opts.defaultValue;
      return map.get(selection) ?? selection;
    },
    async multiSelect(question, choices, opts) {
      if (choices.length === 0) return [];
      const { displays, map } = buildChoiceDisplays(choices);
      const selected = (opts.defaultValues ?? [])
        .map((val) => {
          const idx = choices.findIndex((c) => c.value === val);
          return idx >= 0 ? displays[idx] : undefined;
        })
        .filter(Boolean) as string[];
      const useFilter = opts.useFilter ?? choices.length > MULTI_THRESHOLD;
      const base = useFilter
        ? ['filter', '--no-limit', '--header', question, '--prompt', '› ', '--placeholder', 'Filter options']
        : [
            'choose',
            '--no-limit',
            '--cursor',
            '› ',
            '--cursor-prefix',
            '› ',
            '--selected-prefix',
            '◆ ',
            '--unselected-prefix',
            '  ',
            '--height',
            Math.min(14, choices.length + 3).toString(),
            '--header',
            question,
          ];
      if (selected.length) {
        base.push('--selected', selected.join(','));
      }
      const res = await runGum([...base, '--', ...displays]);
      exitIfAborted(res);
      const selectedLines = res.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      return selectedLines.map((line) => map.get(line) ?? line);
    },
    async intro(message: string) {
      await renderPanel(`✦ ${message}`, 'accent');
    },
    async outro(message: string) {
      if (!message) return;
      await renderPanel(message, 'muted');
    },
    spinner: createStatusSpinner,
  };
}

let activeDriver: PromptDriver = createGumDriver();

export function setPromptDriver(driver: PromptDriver): void {
  activeDriver = driver;
}

export function resetPromptDriver(): void {
  activeDriver = createGumDriver();
}

function driver(): PromptDriver {
  return activeDriver;
}

export async function intro(message: string): Promise<void> {
  if (!message) return;
  if (!canPrompt()) {
    console.log(message);
    return;
  }
  if (driver().intro) {
    await driver().intro!(message);
  } else {
    await renderPanel(message, 'accent');
  }
}

export async function outro(message: string): Promise<void> {
  if (!message) return;
  if (!canPrompt()) {
    console.log(message);
    return;
  }
  if (driver().outro) {
    await driver().outro!(message);
  } else {
    await renderPanel(message, 'muted');
  }
}

export function spinner(): SpinnerHandle {
  return driver().spinner();
}

export async function promptText(question: string, opts: TextOptions = {}): Promise<string> {
  if (!canPrompt()) {
    const fallback = opts.defaultValue ?? '';
    if (opts.required && !opts.allowEmpty && fallback.trim() === '') {
      throw new Error(`Interactive prompting is disabled for "${question}". Provide a value via flags or enable --interactive.`);
    }
    const validation = opts.validate?.(fallback);
    if (validation) throw new Error(validation);
    return fallback;
  }
  while (true) {
    const raw = await driver().text(question, opts);
    const value = raw.trim() === '' && opts.defaultValue !== undefined ? opts.defaultValue : raw;
    if (opts.required && !opts.allowEmpty && value.trim() === '') {
      await renderValidation('A value is required.');
      continue;
    }
    const validation = opts.validate?.(value);
    if (validation) {
      await renderValidation(validation);
      continue;
    }
    return value;
  }
}

export async function promptSecret(question: string, opts: { required?: boolean } = {}): Promise<string> {
  if (!canPrompt()) {
    if (opts.required) {
      throw new Error(`Interactive prompting is disabled for "${question}". Provide a value via flags or enable --interactive.`);
    }
    return '';
  }
  while (true) {
    const raw = await driver().secret(question, { allowEmpty: !opts.required });
    const value = raw.trim();
    if (opts.required && value === '') {
      await renderValidation('A value is required.');
      continue;
    }
    return value;
  }
}

export async function promptConfirm(question: string, defaultValue = false): Promise<boolean> {
  if (!canPrompt()) return Boolean(defaultValue);
  return driver().confirm(question, defaultValue);
}

export async function promptSelect(
  question: string,
  choices: Choice[],
  opts: SelectOptions = {},
): Promise<string | undefined> {
  if (!canPrompt()) {
    if (opts.defaultValue !== undefined) return opts.defaultValue;
    if (opts.allowNone) return undefined;
    throw new Error(`Interactive selection is disabled for "${question}". Provide a value via flags or enable --interactive.`);
  }
  const list = [...choices];
  if (opts.allowNone) list.unshift({ label: 'None', value: '__none__' });
  if (opts.allowCustom) list.push({ label: 'Other…', value: '__custom__' });
  const selection = await driver().select(question, list, { defaultValue: opts.defaultValue });
  if (selection === '__none__') return undefined;
  if (selection === '__custom__') {
    const custom = await promptText('Enter value', { required: true });
    return custom.trim();
  }
  return selection ?? opts.defaultValue;
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

export async function promptMultiSelect(
  question: string,
  choices: string[],
  opts: MultiSelectOptions = {},
): Promise<string[]> {
  if (!canPrompt()) {
    if (opts.required && !opts.allowEmpty && (!opts.defaultValue || opts.defaultValue.length === 0)) {
      throw new Error(`Interactive selection is disabled for "${question}". Provide values via flags or enable --interactive.`);
    }
    return opts.defaultValue ?? [];
  }
  if (choices.length === 0) {
    while (true) {
      const raw = await promptText(question, {
        required: opts.required,
        allowEmpty: opts.allowEmpty,
        placeholder: 'Comma separated values',
      });
      const values = splitList(raw);
      if (values.length === 0 && opts.required && !opts.allowEmpty) {
        await renderValidation('Please select at least one value.');
        continue;
      }
      return values;
    }
  }
  while (true) {
    const selection = await driver().multiSelect(
      question,
      choices.map((value) => ({ label: value, value })),
      { defaultValues: opts.defaultValue },
    );
    if ((selection?.length ?? 0) === 0 && opts.required && !opts.allowEmpty) {
      await renderValidation('Please select at least one value.');
      continue;
    }
    return selection ?? [];
  }
}

// Expose color control passthrough (for testing/tweaks)
export function setColorsEnabled(value: boolean): void {
  setColorEnabled(value);
}
