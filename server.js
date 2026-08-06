require('dotenv').config();
const express = require('express');
const cheerio = require('cheerio');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PLATFORMS = {
  'chatgpt.com': 'chatgpt',
  'chat.openai.com': 'chatgpt',
  'claude.ai': 'claude',
  'gemini.google.com': 'gemini',
  'gemini.google': 'gemini',
  'g.co': 'gemini',
  'grok.com': 'grok',
  'x.ai': 'grok',
  'meta.ai': 'metaai',
  'perplexity.ai': 'perplexity',
};

const PLATFORM_LABELS = {
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  gemini: 'Gemini',
  grok: 'Grok',
  metaai: 'Meta AI',
  perplexity: 'Perplexity',
};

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
        browserPromise = null;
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

  }
}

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
    const gatedStatus = status === 401 || status === 403 ? status : null;

    const selector = WAIT_SELECTORS[platform] || 'main';
    try {
      await page.waitForSelector(selector, { timeout: 15000 });
    } catch {

    }

    await autoScroll(page);
    await new Promise((r) => setTimeout(r, 1000));

    const windowMessages = await extractWindowMessages(page);
    const html = await page.content();

    return { html, windowMessages, gatedStatus };
  } finally {
    await page.close().catch(() => {});
  }
}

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

    }
  });

  return turnsFromMessages(messages);
}

// Words/tags that hint at who is speaking, checked against data-testid,
// data-message-author-role, data-role, role, class, and tag name.
const ROLE_HINT_RE = /user|human|assistant|model|ai\b|bot|gpt|claude|gemini/i;

// Walk the matched element and a few ancestors looking for a role hint.
// Some platforms put the role marker on a wrapper a level or two above the
// element whose class/testid actually matched our "looks like a message"
// selector, so checking only the matched element itself misses it and
// everything falls back to "unknown".
function findRoleNearby($, el) {
  let $cur = $(el);
  for (let i = 0; i < 5 && $cur && $cur.length; i++) {
    // Claude's assistant-turn wrapper carries a `data-test-render-count`
    // attribute (see WAIT_SELECTORS.claude above) but no attribute or
    // class actually containing the word "assistant"/"claude"/etc, so the
    // generic keyword match below would never catch it — check for it
    // explicitly first.
    if ($cur.attr('data-test-render-count') != null) return 'assistant';

    const testid = $cur.attr('data-testid') || '';
    const roleAttr = $cur.attr('data-message-author-role') || $cur.attr('data-role') || $cur.attr('role') || '';
    const cls = $cur.attr('class') || '';
    const tag = ($cur.get(0) && $cur.get(0).tagName) || '';
    const haystack = `${testid} ${roleAttr} ${cls} ${tag}`;
    const match = haystack.match(ROLE_HINT_RE);
    if (match) return match[0].toLowerCase();
    $cur = $cur.parent();
  }
  return null;
}

function tryDomExtract(html) {
  const $ = cheerio.load(html);
  $('script, style, nav, footer, header, svg').remove();

  // Strip per-message toolbar/menu chrome (Copy / Report / Regenerate /
  // share buttons, etc.) BEFORE reading any text, so it can't get glued
  // onto the actual message text when we read a container's .text().
  $(
    'button, [role="button"], [role="toolbar"], [role="menu"], [role="menuitem"], ' +
    '[class*="toolbar" i], [class*="actions" i], [class*="menu" i], [class*="dropdown" i], ' +
    '[aria-label*="copy" i], [aria-label*="report" i], [aria-label*="regenerate" i], [aria-label*="share" i], ' +
    '[aria-label*="expand" i], [aria-label*="good response" i], [aria-label*="bad response" i]'
  ).remove();

  const all = $(
    '[data-message-author-role], [data-testid*="message" i], [data-test-render-count], ' +
    '[class*="message" i], [class*="turn" i], [class*="prose" i], [class*="markdown" i], ' +
    '[class*="response" i], user-query, user-query-content, model-response, message-content'
  ).toArray();

  // If a matched container has ANOTHER matched container nested inside it,
  // reading .text() on the outer one double-counts the inner one's content
  // (and often pulls in stray sibling text like timestamps). Keep only the
  // innermost ("leaf") matches.
  const candidates = all.filter((el) => {
    return !all.some((other) => other !== el && $(other).parents().toArray().includes(el));
  });

  const turns = [];
  if (candidates.length) {
    candidates.forEach((el) => {
      const $el = $(el);
      const role = findRoleNearby($, el) || 'unknown';
      const text = $el.text().replace(/\s+/g, ' ').trim();
      if (text) turns.push({ role, text });
    });
  }

  if (turns.length) return turns;

  const bodyText = $('body').text().replace(/\n{3,}/g, '\n\n').trim();
  return bodyText ? [{ role: 'page', text: bodyText }] : null;
}

// ── Cross-platform cleanup pass ──────────────────────────────────────────
// Applied to whatever turns came back, regardless of which method found
// them (window-hydration / structured / dom-fallback).

// Some platforms glue an accessibility label straight onto the front of
// the real message text in the same text node — e.g. Gemini's user turns
// come through as "You said Hi Rudransh, I came across..." where "You
// said" is a screen-reader label, not part of the actual message. This
// strips just that leading label rather than dropping the whole turn,
// since (unlike an initial, wrong hypothesis) the rest of the text is a
// completely real message that needs to stay.
function stripLeadingVoicePrefix(text) {
  return text.replace(/^\s*you\s+said:?\s+/i, '');
}

const UI_CHROME_WORDS = [
  'copy public link',
  'copy link',
  'copy prompt',
  'report',
  'regenerate response',
  'regenerate',
  'share',
  'edit response',
  'edit',
  'like',
  'dislike',
  'expand text',
  'collapse text',
  'good response',
  'bad response',
  'thumb up',
  'thumb down',
];

function isUiChromeOnly(text) {
  const lower = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!lower) return true;
  const stripped = UI_CHROME_WORDS.reduce((s, w) => s.split(w).join(''), lower);
  return stripped.trim().length === 0;
}

// Recovers roles for turns the DOM pass couldn't label ("unknown"), by
// alternating outward from whichever turns WERE correctly identified.
// Real conversations strictly alternate speakers, so a run of "unknown"
// turns sitting between (or next to) correctly-labeled ones can be
// resolved purely from their position — this is what actually fixes
// Gemini's assistant turns, which come through with no role marker at
// all even though the user turns right next to them are labeled fine.
function inferRolesByAlternation(turns) {
  const isUserRole = (role) => ['user', 'human'].includes((role || '').toLowerCase());
  const isKnown = (t) => t.role && t.role.toLowerCase() !== 'unknown';

  if (!turns.some(isKnown)) {
    // Nothing at all to anchor to — fall back to plain alternation,
    // starting with the user, since a conversation always opens there.
    return turns.map((t, i) => ({ ...t, role: i % 2 === 0 ? 'user' : 'assistant' }));
  }

  return turns.map((t, i) => {
    if (isKnown(t)) return t;

    let nearestIndex = -1;
    let nearestDist = Infinity;
    turns.forEach((other, j) => {
      if (!isKnown(other)) return;
      const dist = Math.abs(j - i);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestIndex = j;
      }
    });

    if (nearestIndex === -1) return { ...t, role: i % 2 === 0 ? 'user' : 'assistant' };

    const sameParity = Math.abs(nearestIndex - i) % 2 === 0;
    const anchorIsUser = isUserRole(turns[nearestIndex].role);
    const thisIsUser = sameParity ? anchorIsUser : !anchorIsUser;
    return { ...t, role: thisIsUser ? 'user' : 'assistant' };
  });
}

function cleanupTurns(turns) {
  const withRoles = inferRolesByAlternation(turns);

  const cleaned = [];
  for (const raw of withRoles) {
    let text = (raw.text || '').replace(/\s+/g, ' ').trim();
    text = stripLeadingVoicePrefix(text);
    if (!text) continue;
    if (isUiChromeOnly(text)) continue;

    const prev = cleaned[cleaned.length - 1];
    if (prev) {
      const a = prev.text;
      const b = text;
      // Collapse exact repeats, and cases where one turn's text is fully
      // contained in the other's (duplicate/overlapping DOM matches) —
      // keep whichever version is longer/more complete.
      if (a === b || a.includes(b) || b.includes(a)) {
        if (b.length > a.length) prev.text = b;
        continue;
      }
    }
    cleaned.push({ ...raw, text });
  }
  return cleaned;
}

const ASSISTANT_ROLE_WORDS = ['assistant', 'ai', 'bot', 'model', 'gpt', 'chatgpt', 'claude', 'gemini', 'grok'];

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

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const GEMINI_KEYS = (process.env.GEMINI_API_KEYS || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);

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
      const message = err?.message || String(err);
      console.error(`[summarize] key #${i + 1}/${GEMINI_KEYS.length} failed:`, message);
      lastError = err instanceof Error ? err : new Error(message);
    }
  }

  throw lastError || new Error('All configured Gemini keys failed.');
}

app.post('/api/summarize', async (req, res) => {

  const { text: rawText, textB64 } = req.body || {};

  let text = rawText;
  if (!text && typeof textB64 === 'string') {
    try {
      text = Buffer.from(textB64, 'base64').toString('utf8');
    } catch {
      return res.status(400).json({ error: 'Malformed "textB64" payload.' });
    }
  }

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

    if (turns) turns = cleanupTurns(turns);

    if (!turns || !turns.length) {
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
