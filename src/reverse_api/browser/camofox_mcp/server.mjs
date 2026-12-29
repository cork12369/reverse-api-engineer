#!/usr/bin/env node
/**
 * Stdio MCP server for Reverse API Engineer's `camofox` agent provider.
 *
 * Supports two backends transparently:
 *   1. Live Camofox HTTP server (--camofox-url, e.g. http://127.0.0.1:9377) when
 *      reachable and healthy — reuses the daemon's browser/proxy setup, records a
 *      HAR via Playwright recordHar, and downloads it into <save-har-path>/<run-id>/recording.har
 *      on browser_close.
 *   2. Direct Camoufox Playwright Firefox launch (default fallback when no daemon is
 *      running) — resolves `camoufox-js` and `playwright-core` from --camofox-dir
 *      (or ~/camofox-browser) with zero idle RAM footprint and native recordHar.
 *
 * Protocol: newline-delimited JSON-RPC 2.0 over stdin/stdout (one JSON object per line),
 * matching `reverse_api.privacy.shield`'s exact wire contract.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { createRequire } from 'node:module';

function parseArgs(argv) {
  const opts = {
    runId: `run-${Date.now()}`,
    saveHarPath: '',
    headless: false,
    camofoxUrl: '',
    camofoxApiKey: '',
    camofoxDir: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--run-id' && argv[i + 1]) opts.runId = argv[++i];
    else if (a === '--save-har-path' && argv[i + 1]) opts.saveHarPath = argv[++i];
    else if (a === '--headless') opts.headless = true;
    else if (a === '--camofox-url' && argv[i + 1]) opts.camofoxUrl = argv[++i].replace(/\/+$/, '');
    else if (a === '--camofox-api-key' && argv[i + 1]) opts.camofoxApiKey = argv[++i];
    else if (a === '--camofox-dir' && argv[i + 1]) opts.camofoxDir = argv[++i];
  }
  return opts;
}

const OPTS = parseArgs(process.argv.slice(2));
const HAR_FILE = OPTS.saveHarPath
  ? path.join(OPTS.saveHarPath, OPTS.runId, 'recording.har')
  : '';

function logErr(msg) {
  process.stderr.write(`[camofox-mcp] ${msg}\n`);
}

function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text: String(text) }],
    ...(isError ? { isError: true } : {}),
  };
}

const TOOLS = [
  {
    name: 'browser_navigate',
    description: 'Open a URL in the Camofox anti-detection Firefox browser and return its title and accessibility snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The http:// or https:// URL to open.' },
        wait_until: {
          type: 'string',
          enum: ['domcontentloaded', 'load', 'networkidle'],
          description: 'Navigation wait condition (default: domcontentloaded).',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_snapshot',
    description: 'Get the current page accessibility snapshot with element refs (e.g. e1, e2) for clicking and typing.',
    inputSchema: {
      type: 'object',
      properties: {
        offset: { type: 'integer', description: 'Character offset for paginated snapshots (default: 0).' },
        max_chars: { type: 'integer', description: 'Maximum characters to return (default: 30000).' },
      },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element by snapshot ref (e.g. "e5") or CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. "e5").' },
        selector: { type: 'string', description: 'CSS selector fallback if no ref is given.' },
      },
    },
  },
  {
    name: 'browser_type',
    description: 'Type text into an input element by snapshot ref or CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector fallback.' },
        text: { type: 'string', description: 'Text to enter.' },
        clear: { type: 'boolean', description: 'Clear existing value first (default: true).' },
        submit: { type: 'boolean', description: 'Press Enter after typing (default: false).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'browser_press_key',
    description: 'Press a keyboard key (e.g. Enter, Tab, Escape, ArrowDown).',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Playwright key name.' },
      },
      required: ['key'],
    },
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the page in a direction.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], description: 'Scroll direction (default: down).' },
        amount: { type: 'integer', description: 'Pixels to scroll (default: 700).' },
      },
    },
  },
  {
    name: 'browser_evaluate',
    description: 'Run a JavaScript expression or function in the page context and return its JSON result.',
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression or arrow function to evaluate.' },
      },
      required: ['expression'],
    },
  },
  {
    name: 'browser_wait_for',
    description: 'Wait for a fixed duration, text to appear, or a CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        time_ms: { type: 'integer', description: 'Milliseconds to wait (max 30000).' },
        text: { type: 'string', description: 'Wait until this text appears on the page.' },
        selector: { type: 'string', description: 'Wait until this CSS selector is visible.' },
        timeout_ms: { type: 'integer', description: 'Timeout in ms (default: 10000).' },
      },
    },
  },
  {
    name: 'browser_network_requests',
    description: 'List HTTP requests captured so far (filtering out static assets by default) to spot API endpoints.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional case-insensitive URL substring filter.' },
        include_static: { type: 'boolean', description: 'Include images, fonts, stylesheets, media (default: false).' },
        limit: { type: 'integer', description: 'Maximum entries to return (default: 100).' },
      },
    },
  },
  {
    name: 'browser_take_screenshot',
    description: 'Take a PNG screenshot of the current viewport or a specific element (kept under 1MB).',
    inputSchema: {
      type: 'object',
      properties: {
        full_page: { type: 'boolean', description: 'Capture full scrollable page (default: false).' },
        selector: { type: 'string', description: 'Optional CSS selector for element screenshot.' },
      },
    },
  },
  {
    name: 'browser_close',
    description: 'Close the Camofox browser session and flush the recorded HAR file to disk.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

// ---------------------------------------------------------------------------
// Module resolution for Direct Camoufox mode
// ---------------------------------------------------------------------------

function resolveCamoufoxModules() {
  const candidates = [];
  if (OPTS.camofoxDir) candidates.push(path.join(OPTS.camofoxDir, 'package.json'));
  if (process.env.RAE_CAMOFOX_DIR) candidates.push(path.join(process.env.RAE_CAMOFOX_DIR, 'package.json'));
  candidates.push(path.join(os.homedir(), 'camofox-browser', 'package.json'));
  candidates.push(path.join(process.cwd(), 'package.json'));

  let lastErr = null;
  for (const pkgPath of candidates) {
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      const camoufox = req('camoufox-js');
      const playwright = req('playwright-core');
      if (camoufox?.launchOptions && playwright?.firefox) {
        return { camoufox, playwright, from: pkgPath };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Could not load camoufox-js and playwright-core (checked: ${candidates.join(', ')}). ` +
    `Install camofox-browser or set camofox_dir / RAE_CAMOFOX_DIR. ${lastErr ? lastErr.message : ''}`
  );
}

// ---------------------------------------------------------------------------
// Backend 1: Direct Camoufox (Playwright Firefox via camoufox-js)
// ---------------------------------------------------------------------------

const INTERACTIVE_ROLES = new Set([
  'link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'slider', 'spinbutton',
]);

class DirectCamofoxBackend {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.refs = new Map();
    this.network = [];
    this.closed = false;
  }

  async ensurePage() {
    if (this.page && !this.page.isClosed()) return this.page;
    const { camoufox, playwright } = resolveCamoufoxModules();
    if (HAR_FILE) {
      await fsp.mkdir(path.dirname(HAR_FILE), { recursive: true });
    }
    const opts = await camoufox.launchOptions({
      headless: OPTS.headless,
      humanize: true,
    });
    this.browser = await playwright.firefox.launch(opts);
    const contextOptions = {
      viewport: { width: 1280, height: 800 },
    };
    if (HAR_FILE) {
      contextOptions.recordHar = { path: HAR_FILE, content: 'embed' };
    }
    this.context = await this.browser.newContext(contextOptions);
    this.page = await this.context.newPage();
    this.closed = false;
    this._attachListeners(this.page);
    this.context.on('page', (newPage) => {
      this._attachListeners(newPage);
      this.page = newPage;
    });
    return this.page;
  }

  _attachListeners(page) {
    page.on('response', (response) => {
      try {
        const req = response.request();
        this.network.push({
          method: req.method(),
          url: req.url(),
          status: response.status(),
          resourceType: req.resourceType(),
          contentType: response.headers()['content-type'] || '',
        });
        if (this.network.length > 1000) {
          this.network.splice(0, this.network.length - 1000);
        }
      } catch {
        // ignore detached page race
      }
    });
  }

  async navigate({ url, wait_until = 'domcontentloaded' }) {
    const page = await this.ensurePage();
    await page.goto(url, { waitUntil: wait_until, timeout: 45000 });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    const title = await page.title().catch(() => '');
    const snap = await this.snapshot({ offset: 0, max_chars: 12000 });
    return `URL: ${page.url()}\nTitle: ${title}\n\n${snap}`;
  }

  async snapshot({ offset = 0, max_chars = 30000 } = {}) {
    const page = await this.ensurePage();
    this.refs.clear();
    let raw = '';
    try {
      raw = await page.locator('body').ariaSnapshot();
    } catch {
      raw = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    }
    let counter = 0;
    const roleCounts = new Map();
    const lines = raw.split('\n').map((line) => {
      const m = line.match(/^(\s*-\s+)([a-zA-Z]+)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/);
      if (!m) return line;
      const [, prefix, role, name, rest] = m;
      const lowRole = role.toLowerCase();
      if (!INTERACTIVE_ROLES.has(lowRole)) return line;
      const key = `${lowRole}:${name ?? ''}`;
      const nth = roleCounts.get(key) || 0;
      roleCounts.set(key, nth + 1);
      const ref = `e${++counter}`;
      this.refs.set(ref, { role: lowRole, name: name ? name.replace(/\\"/g, '"') : '', nth });
      const namePart = name !== undefined ? ` "${name}"` : '';
      return `${prefix}${role}${namePart} [${ref}]${rest}`;
    });
    const full = lines.join('\n');
    const start = Math.max(0, Number(offset) || 0);
    const limit = Math.max(500, Math.min(Number(max_chars) || 30000, 80000));
    const slice = full.slice(start, start + limit);
    const header = `URL: ${page.url()} | refs: ${counter} | chars: ${start}-${start + slice.length}/${full.length}`;
    return `${header}\n\n${slice}`;
  }

  _locatorFor(page, { ref, selector }) {
    if (ref) {
      const info = this.refs.get(ref);
      if (!info) throw new Error(`Unknown ref "${ref}". Call browser_snapshot first to get current refs.`);
      const opts = info.name ? { name: info.name, exact: true } : {};
      return page.getByRole(info.role, opts).nth(info.nth);
    }
    if (selector) return page.locator(selector).first();
    throw new Error('Provide either ref or selector.');
  }

  async click(args) {
    const page = await this.ensurePage();
    const loc = this._locatorFor(page, args);
    await loc.click({ timeout: 15000 });
    await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
    return `Clicked ${args.ref || args.selector}. Current URL: ${page.url()}`;
  }

  async type({ ref, selector, text, clear = true, submit = false }) {
    const page = await this.ensurePage();
    const loc = this._locatorFor(page, { ref, selector });
    if (clear) {
      await loc.fill(String(text), { timeout: 15000 });
    } else {
      await loc.click({ timeout: 15000 });
      await loc.type(String(text), { delay: 25, timeout: 15000 });
    }
    if (submit) {
      await page.keyboard.press('Enter');
      await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    }
    return `Typed into ${ref || selector}.${submit ? ' Pressed Enter.' : ''} Current URL: ${page.url()}`;
  }

  async pressKey({ key }) {
    const page = await this.ensurePage();
    await page.keyboard.press(String(key));
    return `Pressed ${key}. Current URL: ${page.url()}`;
  }

  async scroll({ direction = 'down', amount = 700 }) {
    const page = await this.ensurePage();
    const px = Number(amount) || 700;
    const dx = direction === 'right' ? px : direction === 'left' ? -px : 0;
    const dy = direction === 'down' ? px : direction === 'up' ? -px : 0;
    await page.mouse.wheel(dx, dy);
    await page.waitForTimeout(300);
    return `Scrolled ${direction} by ${px}px.`;
  }

  async evaluate({ expression }) {
    const page = await this.ensurePage();
    const val = await page.evaluate(async (src) => {
      const fn = (0, eval)(`(${src})`);
      return typeof fn === 'function' ? await fn() : fn;
    }, String(expression));
    const rendered = val === undefined ? 'undefined' : JSON.stringify(val, null, 2);
    return `### Result\n${rendered}`;
  }

  async waitFor({ time_ms, text, selector, timeout_ms = 10000 }) {
    const page = await this.ensurePage();
    const timeout = Math.min(Math.max(Number(timeout_ms) || 10000, 100), 30000);
    if (selector) {
      await page.locator(selector).first().waitFor({ state: 'visible', timeout });
      return `Selector visible: ${selector}`;
    }
    if (text) {
      await page.getByText(text).first().waitFor({ state: 'visible', timeout });
      return `Text visible: ${text}`;
    }
    const ms = Math.min(Math.max(Number(time_ms) || 1000, 50), 30000);
    await page.waitForTimeout(ms);
    return `Waited ${ms}ms.`;
  }

  async networkRequests({ filter = '', include_static = false, limit = 100 } = {}) {
    const staticTypes = new Set(['image', 'media', 'font', 'stylesheet']);
    let items = this.network;
    if (!include_static) items = items.filter((r) => !staticTypes.has(r.resourceType));
    if (filter) {
      const needle = String(filter).toLowerCase();
      items = items.filter((r) => r.url.toLowerCase().includes(needle));
    }
    const slice = items.slice(-Math.min(Math.max(Number(limit) || 100, 1), 500));
    if (!slice.length) return 'No matching network requests captured yet.';
    return slice
      .map((r) => `${r.method} ${r.status} [${r.resourceType}] ${r.contentType ? `(${r.contentType.split(';')[0]}) ` : ''}${r.url}`)
      .join('\n');
  }

  async screenshot({ full_page = false, selector } = {}) {
    const page = await this.ensurePage();
    const target = selector ? page.locator(selector).first() : page;
    const buf = await target.screenshot({ fullPage: selector ? undefined : Boolean(full_page), type: 'png' });
    if (buf.length > 900 * 1024) {
      return textResult(
        `Screenshot is ${Math.round(buf.length / 1024)}KB (over 900KB safety limit). ` +
        'Pass full_page=false or a narrower CSS selector, or use browser_snapshot instead.',
        true,
      );
    }
    return {
      content: [{ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' }],
    };
  }

  async close() {
    if (this.closed) return 'Browser already closed.';
    this.closed = true;
    const ctx = this.context;
    const browser = this.browser;
    this.page = null;
    this.context = null;
    this.browser = null;
    if (ctx) await ctx.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    return await summarizeHar(HAR_FILE);
  }
}

// ---------------------------------------------------------------------------
// Backend 2: Live Camofox HTTP Server (e.g. http://127.0.0.1:9377)
// ---------------------------------------------------------------------------

class DaemonCamofoxBackend {
  constructor(baseUrl, apiKey) {
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.userId = `rae-${OPTS.runId}`;
    this.sessionKey = `rae-${OPTS.runId}`;
    this.tabId = null;
    this.closed = false;
  }

  _headers(extra = {}) {
    const h = { 'Content-Type': 'application/json', ...extra };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async _req(method, route, body = null) {
    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: this._headers(),
      body: body === null ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Camofox ${method} ${route} -> ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  async ensureTab(initialUrl = undefined) {
    if (this.tabId) return this.tabId;
    const payload = {
      userId: this.userId,
      sessionKey: this.sessionKey,
      recordHar: Boolean(HAR_FILE),
      ...(initialUrl ? { url: initialUrl } : {}),
    };
    const res = await this._req('POST', '/tabs', payload);
    const data = await res.json();
    this.tabId = data.tabId;
    this.closed = false;
    return this.tabId;
  }

  async navigate({ url }) {
    if (!this.tabId) {
      await this.ensureTab(url);
    } else {
      await this._req('POST', `/tabs/${encodeURIComponent(this.tabId)}/navigate`, {
        userId: this.userId,
        url,
      });
    }
    const snap = await this.snapshot({ offset: 0, max_chars: 12000 });
    return snap;
  }

  async snapshot({ offset = 0 } = {}) {
    const tabId = await this.ensureTab();
    const qs = new URLSearchParams({ userId: this.userId, offset: String(offset || 0) });
    const res = await this._req('GET', `/tabs/${encodeURIComponent(tabId)}/snapshot?${qs}`);
    const data = await res.json();
    return `URL: ${data.url} | refs: ${data.refsCount ?? '?'} | truncated: ${Boolean(data.truncated)}\n\n${data.snapshot || ''}`;
  }

  async click({ ref, selector }) {
    const tabId = await this.ensureTab();
    const res = await this._req('POST', `/tabs/${encodeURIComponent(tabId)}/click`, {
      userId: this.userId,
      ...(ref ? { ref } : {}),
      ...(selector ? { selector } : {}),
    });
    const data = await res.json();
    return `Clicked ${ref || selector}. Current URL: ${data.url || ''}`;
  }

  async type({ ref, selector, text, submit = false }) {
    const tabId = await this.ensureTab();
    await this._req('POST', `/tabs/${encodeURIComponent(tabId)}/type`, {
      userId: this.userId,
      text: String(text),
      ...(ref ? { ref } : {}),
      ...(selector ? { selector } : {}),
    });
    if (submit) {
      await this.pressKey({ key: 'Enter' });
    }
    return `Typed into ${ref || selector}.${submit ? ' Pressed Enter.' : ''}`;
  }

  async pressKey({ key }) {
    const tabId = await this.ensureTab();
    await this._req('POST', `/tabs/${encodeURIComponent(tabId)}/press`, {
      userId: this.userId,
      key: String(key),
    });
    return `Pressed ${key}.`;
  }

  async scroll({ direction = 'down', amount = 700 }) {
    const tabId = await this.ensureTab();
    await this._req('POST', `/tabs/${encodeURIComponent(tabId)}/scroll`, {
      userId: this.userId,
      direction,
      amount: Number(amount) || 700,
    });
    return `Scrolled ${direction} by ${amount}px.`;
  }

  async evaluate({ expression }) {
    const tabId = await this.ensureTab();
    const res = await this._req('POST', `/tabs/${encodeURIComponent(tabId)}/evaluate`, {
      userId: this.userId,
      expression: String(expression),
    });
    const data = await res.json();
    const rendered = data.result === undefined ? 'undefined' : JSON.stringify(data.result, null, 2);
    return `### Result\n${rendered}`;
  }

  async waitFor({ time_ms = 1000 }) {
    const ms = Math.min(Math.max(Number(time_ms) || 1000, 50), 30000);
    await new Promise((r) => setTimeout(r, ms));
    return `Waited ${ms}ms.`;
  }

  async networkRequests({ filter = '', include_static = false, limit = 100 } = {}) {
    const tabId = await this.ensureTab();
    const qs = new URLSearchParams({
      userId: this.userId,
      includeStatic: include_static ? 'true' : 'false',
      limit: String(limit || 100),
      ...(filter ? { filter } : {}),
    });
    const res = await this._req('GET', `/tabs/${encodeURIComponent(tabId)}/network?${qs}`);
    const data = await res.json();
    const list = data.requests || [];
    if (!list.length) return 'No matching network requests captured yet.';
    return list
      .map((r) => `${r.method} ${r.status} [${r.resourceType}] ${r.contentType ? `(${r.contentType.split(';')[0]}) ` : ''}${r.url}`)
      .join('\n');
  }

  async screenshot({ full_page = false } = {}) {
    const tabId = await this.ensureTab();
    const qs = new URLSearchParams({ userId: this.userId, fullPage: full_page ? 'true' : 'false' });
    const res = await this._req('GET', `/tabs/${encodeURIComponent(tabId)}/screenshot?${qs}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 900 * 1024) {
      return textResult(
        `Screenshot is ${Math.round(buf.length / 1024)}KB (over 900KB limit). Use browser_snapshot instead.`,
        true,
      );
    }
    return {
      content: [{ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' }],
    };
  }

  async close() {
    if (this.closed) return 'Browser already closed.';
    this.closed = true;
    const res = await this._req('DELETE', `/sessions/${encodeURIComponent(this.userId)}`);
    const data = await res.json().catch(() => ({}));
    this.tabId = null;
    if (HAR_FILE && data.harFilename) {
      await fsp.mkdir(path.dirname(HAR_FILE), { recursive: true });
      const dl = await this._req(
        'GET',
        `/sessions/${encodeURIComponent(this.userId)}/hars/${encodeURIComponent(data.harFilename)}`,
      );
      const buf = Buffer.from(await dl.arrayBuffer());
      await fsp.writeFile(HAR_FILE, buf);
      await this._req(
        'DELETE',
        `/sessions/${encodeURIComponent(this.userId)}/hars/${encodeURIComponent(data.harFilename)}`,
      ).catch(() => {});
    }
    return await summarizeHar(HAR_FILE);
  }
}

async function summarizeHar(harPath) {
  if (!harPath) return 'Browser closed.';
  try {
    const raw = await fsp.readFile(harPath, 'utf8');
    const parsed = JSON.parse(raw);
    const count = Array.isArray(parsed?.log?.entries) ? parsed.log.entries.length : 0;
    return `Browser closed. HAR saved to ${harPath} (${count} entries).`;
  } catch (err) {
    return `Browser closed, but HAR could not be verified at ${harPath}: ${err.message}`;
  }
}

async function probeDaemon(url) {
  if (!url) return false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(`${url}/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Backend selection + JSON-RPC 2.0 MCP loop
// ---------------------------------------------------------------------------

let backendPromise = null;

async function getBackend() {
  if (!backendPromise) {
    backendPromise = (async () => {
      if (OPTS.camofoxUrl && await probeDaemon(OPTS.camofoxUrl)) {
        logErr(`using live Camofox server at ${OPTS.camofoxUrl}`);
        return new DaemonCamofoxBackend(OPTS.camofoxUrl, OPTS.camofoxApiKey);
      }
      logErr('launching direct Camoufox Firefox instance');
      return new DirectCamofoxBackend();
    })();
  }
  return backendPromise;
}

async function dispatchTool(name, args = {}) {
  const b = await getBackend();
  switch (name) {
    case 'browser_navigate':
      return textResult(await b.navigate(args));
    case 'browser_snapshot':
      return textResult(await b.snapshot(args));
    case 'browser_click':
      return textResult(await b.click(args));
    case 'browser_type':
      return textResult(await b.type(args));
    case 'browser_press_key':
      return textResult(await b.pressKey(args));
    case 'browser_scroll':
      return textResult(await b.scroll(args));
    case 'browser_evaluate':
      return textResult(await b.evaluate(args));
    case 'browser_wait_for':
      return textResult(await b.waitFor(args));
    case 'browser_network_requests':
      return textResult(await b.networkRequests(args));
    case 'browser_take_screenshot':
      return await b.screenshot(args);
    case 'browser_close':
      return textResult(await b.close());
    default:
      return textResult(`Unknown tool: ${name}`, true);
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05';
      if (hasId) {
        writeJson({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'rae-camofox-mcp', version: '0.1.0' },
          },
        });
      }
      return;
    }
    if (method === 'notifications/initialized') {
      return;
    }
    if (method === 'ping') {
      if (hasId) writeJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      if (hasId) writeJson({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      let result;
      try {
        result = await dispatchTool(toolName, toolArgs);
      } catch (err) {
        result = textResult(`Error in ${toolName}: ${err?.message || String(err)}`, true);
      }
      if (hasId) writeJson({ jsonrpc: '2.0', id, result });
      return;
    }
    if (hasId) {
      writeJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (hasId) {
      writeJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || String(err) },
      });
    }
  }
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    logErr(`invalid JSON-RPC line: ${err.message}`);
    return;
  }
  queue = queue.then(() => handleMessage(parsed));
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await queue;
    if (backendPromise) {
      const b = await backendPromise;
      await b.close().catch(() => {});
    }
  } finally {
    process.exit(0);
  }
}

rl.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
