require('dotenv').config();
const express = require('express');
const cheerio = require('cheerio');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');
// Plain puppeteer is easily fingerprinted as a headless bot (missing
// navigator.webdriver spoofing, no chrome runtime, etc.), which is what
// makes Cloudflare/other bot-management in front of claude.ai return a
// 403 even for a public, non-private share link. puppeteer-extra + the
// stealth plugin patches over most of those tells.
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PLATFORMS = {
  'chatgpt.com': 'chatgpt',
  'chat.openai.com': 'chatgpt',
  'claude.ai': 'claude',
  'gemini.google.com': 'gemini',
  // Google migrated Gemini share links from gemini.google.com/share/...
  // to the standalone share.gemini.google domain (note: .google, not
  // .google.com). Both are matched here.
  'gemini.google': 'gemini',
  'g.co': 'gemini',
  'grok.com': 'grok',
  'x.ai': 'grok',
  'meta.ai': 'metaai',
  'perplexity.ai': 'perplexity',
};

// Human-friendly display names, used to label the bot's turns instead of a
// generic "ASSISTANT" tag.
const PLATFORM_LABELS = {
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  gemini: 'Gemini',
  grok: 'Grok',
  metaai: 'Meta AI',
  perplexity: 'Perplexity',
};

// Best-effort selector to wait for once the page has loaded. If none of
// these ever show up we still fall through to the other extraction
// strategies, so this is a "nice to have", not a hard requirement.
const WAIT_SELECTORS = {
  chatgpt: '[data-message-author-role], main article',
  claude: '[data-testid="user-message"], [data-test-render-count], main',
  gemini: 'message-content, [data-message-id], main',
  grok: 'main',
  metaai: 'main',
  perplexity: 'main',
};

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function detectPlatform(urlStr) {
  try {
    const host = new URL(urlStr).hostname.replace(/^www\./, '');
    for (const domain of Object.keys(PLATFORMS)) {
      if (host === domain || host.endsWith('.' + domain)) return PLATFORMS[domain];
    }
    return null;
  } catch {
    return null;
  }
}

// ── Headless browser (shared, lazily started) ────────────────────────────
// A plain fetch() only ever sees the server-sent HTML shell for these
// sites — the actual conversation is loaded client-side by JS after the
// page mounts. We have to actually run that JS to see the messages.
let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    browserPromise = puppeteer
      .launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      })
      .catch((err) => {
        browserPromise = null; // allow retry on next request
        throw err;
      });
  }
  return browserPromise;
}

process.on('exit', () => {
  if (browserPromise) browserPromise.then((b) => b.close()).catch(() => {});
});

async function autoScroll(page) {
  try {
    await page.evaluate(async () => {
      await new Promise((resolve) => {
        let total = 0;
        const step = 900;
        const timer = setInterval(() => {
          window.scrollBy(0, step);
          total += step;
          if (total >= document.body.scrollHeight || total > 30000) {
            clearInterval(timer);
            resolve();
          }
        }, 120);
      });
    });
  } catch {
    // non-fatal — some pages don't scroll, that's fine
  }
}

// Runs INSIDE the page, after the JS framework has hydrated. Walks a
// curated set of client-side state containers (React Router loader data,
// Next.js data, Redux/Apollo-style stores, etc.) looking for something
// that looks like a list of chat turns. Cycle-safe and skips DOM
// nodes/functions so it never touches live browser internals.
async function extractWindowMessages(page) {
  try {
    return await page.evaluate(() => {
      function looksLikeMessages(node) {
        return (
          Array.isArray(node) &&
          node.length > 0 &&
          node.every(
            (item) =>
              item &&
              typeof item === 'object' &&
              ('role' in item || 'author' in item) &&
              ('content' in item || 'text' in item || 'parts' in item || 'message' in item)
          )
        );
      }

      function walk(node, depth, seen) {
        if (node == null || depth > 10) return null;
        if (typeof node === 'function') return null;
        if (typeof node !== 'object') return null;
        if (typeof window.Node === 'function' && node instanceof window.Node) return null;
        if (seen.has(node)) return null;
        seen.add(node);

        if (looksLikeMessages(node)) return node;

        if (Array.isArray(node)) {
          for (const item of node) {
            const found = walk(item, depth + 1, seen);
            if (found) return found;
          }
          return null;
        }

        // ChatGPT-style conversation tree: { mapping: { id: { message: {...} } } }
        if (node.mapping && typeof node.mapping === 'object') {
          const values = Object.values(node.mapping)
            .map((n) => n && n.message)
            .filter(Boolean)
            .sort((a, b) => (a.create_time || 0) - (b.create_time || 0));
          if (values.length) return values;
        }

        for (const key of Object.keys(node)) {
          let val;
          try {
            val = node[key];
          } catch {
            continue;
          }
          const found = walk(val, depth + 1, seen);
          if (found) return found;
        }
        return null;
      }

      const roots = [
        window.__reactRouterDataRouter &&
          window.__reactRouterDataRouter.state &&
          window.__reactRouterDataRouter.state.loaderData,
        window.__NEXT_DATA__,
        window.__remixContext,
        window.__APOLLO_STATE__,
        window.__INITIAL_STATE__,
        window.__PRELOADED_STATE__,
      ].filter(Boolean);

      for (const root of roots) {
        const found = walk(root, 0, new WeakSet());
        if (found) return found;
      }
      return null;
    });
  } catch {
    return null;
  }
}

async function fetchRendered(url, platform) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setUserAgent(USER_AGENT);
    await page.setViewport({ width: 1366, height: 900 });
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });

    let response;
    try {
      response = await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
    } catch (err) {
      throw new Error(`Timed out loading that page (${err.message}).`);
    }
    if (!response) {
      throw new Error('No response from that URL.');
    }
    const status = response.status();
    if (status === 404 || status === 410) {
      throw new Error(`Page returned ${status}. The link may be expired or deleted.`);
    }
    // NOTE: we deliberately do NOT bail out here on 401/403 anymore.
    // Sites like claude.ai sit behind bot-management (Cloudflare, etc.)
    // that can return 403 for the *initial* document response to a
    // headless browser even when the share link is genuinely public —
    // the real page (challenge solved, or content rendered client-side
    // afterwards) can still load and contain the conversation. Treating
    // 401/403 as an instant hard failure produced false "may be private"
    // errors for perfectly public links. Instead we keep going and only
    // report "may be private" later, if we truly can't find any
    // conversation content once extraction has been attempted.
    const gatedStatus = status === 401 || status === 403 ? status : null;

    const selector = WAIT_SELECTORS[platform] || 'main';
    try {
      await page.waitForSelector(selector, { timeout: 15000 });
    } catch {
      // Keep going — window-state / DOM fallback extraction may still work
      // even if this particular selector never showed up.
    }

    await autoScroll(page);
    await new Promise((r) => setTimeout(r, 1000)); // let final client rendering settle

    const windowMessages = await extractWindowMessages(page);
    const html = await page.content();

    return { html, windowMessages, gatedStatus };
  } finally {
    await page.close().catch(() => {});
  }
}

// Recursively search a parsed JSON object for the first array/object
// that "looks like" a list of chat messages (has role + content-ish fields).
function findMessageArray(node, depth = 0) {
  if (depth > 8 || node == null) return null;

  if (Array.isArray(node)) {
    const looksLikeMessages = node.length > 0 && node.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        ('role' in item || 'author' in item) &&
        ('content' in item || 'text' in item || 'parts' in item || 'message' in item)
    );
    if (looksLikeMessages) return node;
    for (const item of node) {
      const found = findMessageArray(item, depth + 1);
      if (found) return found;
    }
    return null;
  }

  if (typeof node === 'object') {
    // ChatGPT share pages store turns in a "mapping" object keyed by node id,
    // where each value has { message: { author, content, create_time } }.
    if (node.mapping && typeof node.mapping === 'object') {
      const values = Object.values(node.mapping)
        .map((n) => n && n.message)
        .filter(Boolean)
        .sort((a, b) => (a.create_time || 0) - (b.create_time || 0));
      if (values.length) return values;
    }
    for (const key of Object.keys(node)) {
      const found = findMessageArray(node[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function extractRole(msg) {
  const role =
    (msg.author && (msg.author.role || msg.author.name)) ||
    msg.role ||
    msg.speaker ||
    'unknown';
  return String(role).toLowerCase();
}

function extractText(msg) {
  if (typeof msg.text === 'string') return msg.text;
  if (msg.content) {
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content.parts)) return msg.content.parts.filter(Boolean).join('\n');
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((c) => (typeof c === 'string' ? c : c.text || c.value || ''))
        .filter(Boolean)
        .join('\n');
    }
    if (typeof msg.content.text === 'string') return msg.content.text;
  }
  if (Array.isArray(msg.parts)) return msg.parts.filter(Boolean).join('\n');
  return '';
}

function turnsFromMessages(messages) {
  if (!messages) return null;
  const turns = messages
    .map((m) => ({ role: extractRole(m), text: extractText(m).trim() }))
    .filter((t) => t.text.length > 0);
  return turns.length ? turns : null;
}

// Attempt: pull structured messages out of embedded JSON in the (now
// fully rendered) HTML — Next.js __NEXT_DATA__, or any other
// <script type="application/json"> blob some platforms still SSR.
function tryStructuredExtract(html) {
  const $ = cheerio.load(html);
  const scripts = $('script[type="application/json"], #__NEXT_DATA__, script[type="application/ld+json"]');

  let messages = null;
  scripts.each((_, el) => {
    if (messages) return;
    const raw = $(el).contents().text();
    if (!raw || raw.length < 20) return;
    try {
      const json = JSON.parse(raw);
      const found = findMessageArray(json);
      if (found && found.length) messages = found;
    } catch {
      // not JSON we can parse, skip
    }
  });

  return turnsFromMessages(messages);
}

// Fallback: heuristic DOM scrape of the rendered page. Looks for elements
// carrying role hints (data-message-author-role, aria labels, common
// class names). This is best-effort and will need tweaking if a site's
// markup changes.
function tryDomExtract(html) {
  const $ = cheerio.load(html);
  $('script, style, nav, footer, header, svg').remove();

  const candidates = $('[data-message-author-role], [data-testid*="message"], [class*="message"], [class*="turn"]');
  const turns = [];

  if (candidates.length) {
    candidates.each((_, el) => {
      const $el = $(el);
      const role =
        $el.attr('data-message-author-role') ||
        ($el.attr('class') || '').match(/user|assistant|human|ai|bot/i)?.[0] ||
        'unknown';
      const text = $el.text().trim();
      if (text) turns.push({ role: role.toLowerCase(), text });
    });
  }

  if (turns.length) return turns;

  // Last resort: just return the main visible text as a single block so the
  // user gets *something* rather than an error.
  const bodyText = $('body').text().replace(/\n{3,}/g, '\n\n').trim();
  return bodyText ? [{ role: 'page', text: bodyText }] : null;
}

const ASSISTANT_ROLE_WORDS = ['assistant', 'ai', 'bot', 'model', 'gpt', 'chatgpt', 'claude', 'gemini', 'grok'];

// Turns a raw extracted role ("user", "assistant", "model", ...) into the
// label that should actually be shown: "You" for the human side, the bot's
// real product name (ChatGPT / Claude / Gemini / Grok / Meta AI / Perplexity)
// for the model side, based on which site the transcript came from.
function speakerLabel(role, platform) {
  const r = (role || '').toLowerCase();
  if (['user', 'human'].includes(r)) return 'You';
  if (ASSISTANT_ROLE_WORDS.includes(r)) return PLATFORM_LABELS[platform] || 'Assistant';
  if (r === 'system') return 'System';
  if (r === 'page') return 'Page text';
  return role ? role.charAt(0).toUpperCase() + role.slice(1) : 'Unknown';
}

function formatAsText(turns, sourceUrl, platform) {
  const header = `# Extracted conversation\n# Source: ${sourceUrl}\n# Platform: ${PLATFORM_LABELS[platform] || platform || 'unknown'}\n# Extracted: ${new Date().toISOString()}\n\n`;

  const body = turns
    .map((t) => `--- ${speakerLabel(t.role, platform).toUpperCase()} ---\n${t.text}\n`)
    .join('\n');

  return header + body;
}

// ── Gemini summarization (multi-key rotation) ────────────────────────────
// GEMINI_API_KEYS is a comma-separated list. Free-tier Gemini keys have a
// low per-key rate limit, so instead of failing the moment one key is
// exhausted, we walk the list and use the first key that actually works.
//
// IMPORTANT: this uses the official @google/genai SDK, not a hand-rolled
// fetch() to the REST endpoint with `?key=`. Google has been migrating
// AI Studio to a new "AQ." API key format (replacing the old "AIzaSy..."
// keys), and those new AQ. keys are inconsistently accepted by raw REST
// calls (?key= query param or a manual x-goog-api-key header both return
// errors like 401 ACCESS_TOKEN_TYPE_UNSUPPORTED for a lot of accounts even
// though the key is perfectly valid). The official SDK handles whichever
// key format your account issues correctly, so use that instead of REST.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const GEMINI_KEYS = (process.env.GEMINI_API_KEYS || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);

// Keep the prompt comfortably within the model's context window even for
// very long conversations.
const MAX_SUMMARY_INPUT_CHARS = 100000;

async function summarizeWithGemini(text) {
  if (!GEMINI_KEYS.length) {
    throw new Error('No Gemini API keys configured on the server (set GEMINI_API_KEYS in .env).');
  }

  const trimmed =
    text.length > MAX_SUMMARY_INPUT_CHARS
      ? text.slice(0, MAX_SUMMARY_INPUT_CHARS) + '\n\n[...truncated for length...]'
      : text;

  const prompt =
    'Summarize the following conversation. Focus on the key points, decisions, ' +
    'and conclusions. Use short paragraphs or bullet points where helpful. ' +
    'Do not add commentary about the summarization itself.\n\n' +
    trimmed;

  let lastError = null;

  for (let i = 0; i < GEMINI_KEYS.length; i++) {
    const key = GEMINI_KEYS[i];
    try {
      const ai = new GoogleGenAI({ apiKey: key });
      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: prompt,
      });
      const summary = (response.text || '').trim();

      if (!summary) {
        lastError = new Error(`Key #${i + 1} of ${GEMINI_KEYS.length} returned an empty response.`);
        continue;
      }

      return summary;
    } catch (err) {
      // Log the SDK's *real* error server-side (rate limit, invalid key,
      // API not enabled, bad model name, etc.) so it's actually debuggable
      // instead of being flattened into a generic guess, then move on to
      // the next key — some failures are specific to one key (auth/quota),
      // others (like a bad model name) would repeat on every key, but
      // trying them all is harmless and the final error message will
      // contain the real reason either way.
      const message = err?.message || String(err);
      console.error(`[summarize] key #${i + 1}/${GEMINI_KEYS.length} failed:`, message);
      lastError = err instanceof Error ? err : new Error(message);
    }
  }

  throw lastError || new Error('All configured Gemini keys failed.');
}

app.post('/api/summarize', async (req, res) => {
  const { text } = req.body || {};
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Missing "text" to summarize.' });
  }

  try {
    const summary = await summarizeWithGemini(text);
    res.json({ summary });
  } catch (err) {
    res.status(502).json({ error: `Could not summarize: ${err.message}` });
  }
});

app.post('/api/extract', async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'Missing "url" in request body.' });
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return res.status(400).json({ error: 'That does not look like a valid URL.' });
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    return res.status(400).json({ error: 'Only http/https URLs are supported.' });
  }

  const platform = detectPlatform(url);
  if (!platform) {
    return res.status(400).json({
      error:
        'Unrecognized domain. Supported: chatgpt.com, claude.ai, gemini.google.com, grok.com, meta.ai, perplexity.ai share links.',
    });
  }

  try {
    const { html, windowMessages, gatedStatus } = await fetchRendered(url, platform);

    let turns = turnsFromMessages(windowMessages);
    let method = 'window-hydration';

    if (!turns) {
      turns = tryStructuredExtract(html);
      method = 'structured';
    }
    if (!turns) {
      turns = tryDomExtract(html);
      method = 'dom-fallback';
    }

    if (!turns || !turns.length) {
      // Only now do we mention "may be private" — and only if the page
      // genuinely came back with a 401/403 *and* we still couldn't find
      // any conversation content after actually trying to extract it.
      if (gatedStatus) {
        return res.status(422).json({
          error: `Page returned ${gatedStatus}. The conversation may be private, or the site's bot protection blocked this request.`,
        });
      }
      return res.status(422).json({
        error:
          'Could not find any conversation content on that page. The link may be private, expired, or the site changed its layout.',
      });
    }

    const text = formatAsText(turns, url, platform);
    const labeledTurns = turns.map((t) => ({
      role: t.role,
      speaker: speakerLabel(t.role, platform),
      isUser: ['user', 'human'].includes((t.role || '').toLowerCase()),
      text: t.text,
    }));

    res.json({
      text,
      turns: labeledTurns,
      platform,
      platformLabel: PLATFORM_LABELS[platform] || platform,
      method,
      turnCount: turns.length,
    });
  } catch (err) {
    res.status(502).json({ error: `Could not fetch that URL: ${err.message}` });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Chat extractor running at http://localhost:${PORT}`));