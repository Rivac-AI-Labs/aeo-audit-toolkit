/**
 * AEO crawl audit. Point it at a client site and read the output.
 *
 *   node crawl-audit.js https://client.com
 *   AUDIT_BASE=https://client.com node crawl-audit.js
 *   node crawl-audit.js https://client.com --out before.json
 *   node crawl-audit.js https://client.com --baseline before.json
 *
 * Options (a flag, or the env var in brackets):
 *   --max N           [AUDIT_MAX]           most pages to fetch (default 1000)
 *   --concurrency N   [AUDIT_CONCURRENCY]   parallel requests, capped at 8 (default 6)
 *   --title-budget N  [AUDIT_TITLE_BUDGET]  title length budget (default 60)
 *   --desc-budget N   [AUDIT_DESC_BUDGET]   description length budget (default 158)
 *   --page-kb N       [AUDIT_PAGE_KB]       flag HTML documents larger than this (default 500)
 *   --out FILE        [AUDIT_OUT]           save per-page rows as JSON for a later comparison
 *   --baseline FILE   [AUDIT_BASELINE]      compare this run against a saved --out file
 *
 * Fetches as an AI crawler (GPTBot UA) and never executes JS. Every text figure
 * is measured after removing <script>, <style> and comments and decoding HTML
 * entities, and is reported three ways:
 *
 *   full            tag-stripped text: what a regex extractor sees
 *   minus-hidden    the same after removing every element subtree that carries
 *                   a hidden attribute, nesting honoured: what a DOM-aware
 *                   parser that honours `hidden` sees
 *   minus-opacity0  the same after removing every subtree with an inline
 *                   opacity:0 style: what a renderer that applies inline styles
 *                   but runs no JS sees
 *
 * Why three: a tag-stripping measurement once reported collapsed accordion
 * content as "readable" when the server HTML carried it inside hidden="".
 * Reporting only the first number overstates a fix.
 *
 * Exit codes: 0 finished; 1 finished but --baseline found regressions;
 * 2 could not run (bad arguments, site unreachable, crash).
 * No dependencies, Node 18+ (global fetch).
 */

"use strict";
const fs = require("fs");

// ----------------------------------------------------------------- settings
const argv = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const eq = a.indexOf("=");
    if (eq !== -1) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
    else flags[a.slice(2)] = "true";
  } else positional.push(a);
}

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error("usage: node crawl-audit.js https://client.com [--max N] [--concurrency N] [--out FILE] [--baseline FILE]");
  console.error("   or: AUDIT_BASE=https://client.com node crawl-audit.js");
  process.exit(2);
}
function setting(flag, env, fallback) {
  if (flags[flag] !== undefined) return flags[flag];
  if (process.env[env]) return process.env[env];
  return fallback;
}
function intSetting(flag, env, fallback, min) {
  const raw = setting(flag, env, String(fallback));
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) usage(`--${flag} must be a whole number >= ${min} (got "${raw}")`);
  return n;
}

const baseArg = positional[0] || process.env.AUDIT_BASE || "";
if (!baseArg) usage();
let BASE_URL;
try {
  BASE_URL = new URL(/^https?:\/\//i.test(baseArg) ? baseArg : "https://" + baseArg);
} catch {
  usage(`not a URL: ${baseArg}`);
}
const ORIGIN = BASE_URL.origin;
const HOST = BASE_URL.host;

const MAX = intSetting("max", "AUDIT_MAX", 1000, 1);
const CONCURRENCY_ASKED = intSetting("concurrency", "AUDIT_CONCURRENCY", 6, 1);
const CONCURRENCY = Math.min(CONCURRENCY_ASKED, 8); // it is a production site: stay polite
const TITLE_BUDGET = intSetting("title-budget", "AUDIT_TITLE_BUDGET", 60, 1);
const DESC_BUDGET = intSetting("desc-budget", "AUDIT_DESC_BUDGET", 158, 1);
const PAGE_KB = intSetting("page-kb", "AUDIT_PAGE_KB", 500, 1);
const OUT = setting("out", "AUDIT_OUT", "");
const BASELINE = setting("baseline", "AUDIT_BASELINE", "");
const TIMEOUT_MS = 30000;

const UA_GPTBOT = "GPTBot/1.0 (+https://openai.com/gptbot)";
const CRAWLER_UAS = [
  ["GPTBot", UA_GPTBOT],
  ["ClaudeBot", "ClaudeBot/1.0"],
  ["PerplexityBot", "PerplexityBot/1.0"],
  ["Googlebot", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"],
  ["Browser", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120"],
  ["fetch default", null], // no User-Agent set: Node's fetch sends its own default
];
const AI_BOTS = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "PerplexityBot", "Google-Extended"];

// -------------------------------------------------------------------- fetch
async function get(url, { ua = UA_GPTBOT, redirect = "follow", body = "html" } = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const headers = ua ? { "User-Agent": ua } : {};
      const res = await fetch(url, { headers, redirect, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const h = Object.fromEntries(res.headers);
      const type = h["content-type"] || "";
      let buf = Buffer.alloc(0);
      if (body === "all" || (body === "html" && /html|xml|text|json/i.test(type))) {
        buf = Buffer.from(await res.arrayBuffer());
      } else if (res.body) {
        await res.body.cancel().catch(() => {});
      }
      return { status: res.status, headers: h, type, bytes: buf.length, body: buf.toString("utf8") };
    } catch (e) {
      if (attempt === 2) {
        const cause = e && e.cause ? e.cause.code || e.cause.message : "";
        return { status: "ERR", headers: {}, type: "", bytes: 0, body: "", error: `${e && e.name}: ${cause || (e && e.message)}` };
      }
    }
  }
}

async function pool(items, n, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

// --------------------------------------------------------------- HTML text
// Entities inflate lengths: "&amp;" is 5 characters for 1, "&#x27;" is 6.
// A raw measurement once reported 31 titles over budget when the real,
// decoded figure was 21. Decode in ONE pass so "&amp;lt;" becomes "&lt;".
// Code points rather than literal characters or unicode escapes, so the
// source stays pure ASCII and no editor or tool can turn one into the glyph.
const NAMED = {
  amp: 0x26, lt: 0x3c, gt: 0x3e, quot: 0x22, apos: 0x27, nbsp: 0xa0, ndash: 0x2013,
  mdash: 0x2014, hellip: 0x2026, lsquo: 0x2018, rsquo: 0x2019, ldquo: 0x201c,
  rdquo: 0x201d, copy: 0xa9, reg: 0xae, trade: 0x2122, middot: 0xb7,
  bull: 0x2022, times: 0xd7, rarr: 0x2192, larr: 0x2190, laquo: 0xab, raquo: 0xbb,
};
function decodeEntities(s) {
  return String(s).replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return Object.prototype.hasOwnProperty.call(NAMED, e) ? String.fromCodePoint(NAMED[e]) : m;
  });
}

// Framework payloads (for example Next.js App Router's self.__next_f.push
// flight data) repeat page text inside <script> that is NOT in the DOM.
// Judge presence only after removing every script. Scripts go first so a
// "<!--" inside a script cannot swallow real markup.
function contentHtml(html) {
  return html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, "");
}
function htmlToText(h) {
  return decodeEntities(h.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

const TAG_SOURCE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/.source;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const ATTR_RE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(s) {
  const map = new Map();
  for (const m of s.matchAll(ATTR_RE)) {
    const k = m[1].toLowerCase();
    if (!map.has(k)) map.set(k, m[2] ?? m[3] ?? m[4] ?? "");
  }
  return map;
}

// A real attribute parse, not a substring test: class="flex hidden md:block"
// and aria-hidden="true" must NOT count as the hidden attribute.
const hasHiddenAttr = (attrs) => attrs.includes("hidden") && parseAttrs(attrs).has("hidden");
const isUntilFound = (attrs) =>
  attrs.includes("until-found") && (parseAttrs(attrs).get("hidden") || "").toLowerCase() === "until-found";
function hasInlineOpacityZero(attrs) {
  if (!/opacity/i.test(attrs)) return false;
  const style = parseAttrs(attrs).get("style");
  if (!style) return false;
  return decodeEntities(style).split(";").some((decl) => {
    const i = decl.indexOf(":");
    return i > 0 && decl.slice(0, i).trim().toLowerCase() === "opacity" && Number.parseFloat(decl.slice(i + 1)) === 0;
  });
}

/**
 * Remove every element subtree whose opening tag passes `test`, honouring
 * nesting. A regex cannot do this, so walk the tag stream and count depth of
 * the same tag name. Run it on contentHtml() output so "<" inside scripts
 * cannot be mistaken for tags. An element never closed before the end of the
 * document is kept (conservative: it under-strips rather than wiping the page).
 */
function stripSubtrees(html, test) {
  const re = new RegExp(TAG_SOURCE, "g");
  let out = "";
  let last = 0;
  let stripTag = null;
  let stripStart = 0;
  let depth = 0;
  let m;
  while ((m = re.exec(html))) {
    const [full, slash, name, attrs, selfClose] = m;
    const tag = name.toLowerCase();
    const isVoid = VOID.has(tag) || selfClose === "/";
    if (stripTag === null) {
      if (!slash && !isVoid && test(attrs)) {
        out += html.slice(last, m.index) + " "; // keep a word boundary where the subtree was
        stripTag = tag;
        stripStart = m.index;
        depth = 1;
      }
    } else if (tag === stripTag && !isVoid) {
      if (slash) {
        if (--depth === 0) {
          stripTag = null;
          last = m.index + full.length;
        }
      } else depth++;
    }
  }
  out += html.slice(stripTag === null ? last : stripStart);
  return out;
}
function countTags(html, test) {
  const re = new RegExp(TAG_SOURCE, "g");
  let n = 0;
  let m;
  while ((m = re.exec(html))) if (!m[1] && test(m[3], m[2].toLowerCase())) n++;
  return n;
}

// ------------------------------------------------------------ page parsing
function normPath(pathname) {
  return (pathname || "/").replace(/\/+$/, "") || "/";
}
const SKIP_EXT = /\.(png|jpe?g|gif|webp|avif|svg|ico|pdf|zip|gz|xml|txt|json|css|js|mjs|map|mp4|webm|mp3|woff2?|ttf|otf|eot)$/i;

function extractLinks(html, pageUrl) {
  const links = new Set();
  const withQuery = new Set();
  for (const m of html.matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const raw = decodeEntities((m[1] ?? m[2] ?? m[3] ?? "").trim());
    if (!raw || raw.startsWith("#") || /^(mailto|tel|javascript|data|sms):/i.test(raw)) continue;
    let u;
    try { u = new URL(raw, pageUrl); } catch { continue; }
    if (u.origin !== ORIGIN || SKIP_EXT.test(u.pathname)) continue;
    const p = normPath(u.pathname);
    links.add(p);
    if (u.search) withQuery.add(p + u.search);
  }
  return { links: [...links], withQuery: [...withQuery] };
}

function readMeta(content) {
  const noSvg = content.replace(/<svg\b[\s\S]*?<\/svg>/gi, " "); // SVG <title> is not the page title
  const t = noSvg.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const metas = {};
  for (const m of content.matchAll(/<meta\b([^>]*)>/gi)) {
    const a = parseAttrs(m[1]);
    const key = (a.get("name") || a.get("property") || "").toLowerCase();
    if (key && !(key in metas)) metas[key] = a.get("content") ?? "";
  }
  let canonical = null;
  for (const m of content.matchAll(/<link\b([^>]*)>/gi)) {
    const a = parseAttrs(m[1]);
    if ((a.get("rel") || "").toLowerCase().split(/\s+/).includes("canonical")) {
      canonical = a.get("href") || "";
      break;
    }
  }
  return { rawTitle: t ? t[1].trim() : null, metas, canonical };
}

function jsonLdBlocks(html) {
  const out = [];
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try { out.push(JSON.parse(m[1].trim())); } catch (e) { out.push({ __invalid: e.message }); }
  }
  return out;
}
function topEntities(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => topEntities(n, out));
  else if (node && typeof node === "object") {
    if (node["@type"]) out.push(node);
    if (node["@graph"]) topEntities(node["@graph"], out);
  }
  return out;
}
const typesOf = (e) => (Array.isArray(e["@type"]) ? e["@type"] : [e["@type"]]).map(String);
function deepValues(node, key, out = []) {
  if (Array.isArray(node)) node.forEach((n) => deepValues(n, key, out));
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === key) out.push(v);
      deepValues(v, key, out);
    }
  }
  return out;
}
function placeNames(v, out = []) {
  if (Array.isArray(v)) v.forEach((x) => placeNames(x, out));
  else if (typeof v === "string") out.push(v);
  else if (v && typeof v === "object" && typeof v.name === "string") out.push(v.name);
  return out;
}

// Straight and curly quotes should not decide whether an answer "matches".
const CURLY_SINGLE = new RegExp("[" + String.fromCharCode(0x2018, 0x2019) + "]", "g");
const CURLY_DOUBLE = new RegExp("[" + String.fromCharCode(0x201c, 0x201d) + "]", "g");
const norm = (s) => s.replace(CURLY_SINGLE, "'").replace(CURLY_DOUBLE, '"').replace(/\s+/g, " ").trim();

// A description cut inside "(" or a quote reads as broken. One engagement had
// 22 of 376 truncated descriptions ending inside an open parenthesis.
function unbalanced(s) {
  const count = (ch) => s.split(ch).length - 1;
  const LDQ = String.fromCharCode(0x201c);
  const RDQ = String.fromCharCode(0x201d);
  return count("(") > count(")") || count("[") > count("]") || count('"') % 2 === 1 || count(LDQ) > count(RDQ);
}

function analyse(html, url, path) {
  const content = contentHtml(html);
  const minusHidden = stripSubtrees(content, hasHiddenAttr);
  const minusOpacity = stripSubtrees(content, hasInlineOpacityZero);
  const textFull = htmlToText(content);
  const textMinusHidden = htmlToText(minusHidden);
  const textMinusOpacity = htmlToText(minusOpacity);

  const meta = readMeta(content);
  const m = meta.metas;
  const title = meta.rawTitle == null ? null : decodeEntities(meta.rawTitle).replace(/\s+/g, " ").trim();
  const descRaw = m.description ?? null;
  const desc = descRaw == null ? null : decodeEntities(descRaw).replace(/\s+/g, " ").trim();

  const levels = [...content.matchAll(/<h([1-6])\b/gi)].map((x) => Number(x[1]));
  const firstH1 = levels.indexOf(1);
  let jump = null;
  for (let i = 1; i < levels.length; i++) {
    if (levels[i] > levels[i - 1] + 1) { jump = `h${levels[i - 1]} to h${levels[i]}`; break; }
  }
  const h1Html = (content.match(/<h1\b[\s\S]*?<\/h1>/i) || [""])[0];

  const blocks = jsonLdBlocks(html);
  const entities = topEntities(blocks.filter((b) => !b.__invalid));
  const ldTypes = [...new Set(entities.flatMap(typesOf))];

  // FAQPage answers must appear in the page's own copy. Search with scripts
  // stripped, or the JSON-LD block itself "finds" every answer.
  const nFull = norm(textFull);
  const nVisible = norm(textMinusHidden);
  const faq = { questions: 0, inFull: 0, inMinusHidden: 0, absent: [] };
  for (const e of entities.filter((x) => typesOf(x).includes("FAQPage"))) {
    const qs = Array.isArray(e.mainEntity) ? e.mainEntity : e.mainEntity ? [e.mainEntity] : [];
    for (const q of qs) {
      const ans = [].concat((q && q.acceptedAnswer) || [])[0];
      const a = norm(htmlToText(String((ans && ans.text) || "")));
      if (!a) continue;
      faq.questions++;
      if (nFull.includes(a)) faq.inFull++;
      else faq.absent.push(String(q.name || "").slice(0, 70));
      if (nVisible.includes(a)) faq.inMinusHidden++;
    }
  }

  const { links, withQuery } = extractLinks(content, url);
  const { links: unhiddenLinks } = extractLinks(minusHidden, url);

  return {
    textFull,
    links,
    unhiddenLinks,
    withQuery,
    row: {
      title,
      titleLen: title == null ? null : title.length,
      titleRawLen: meta.rawTitle == null ? null : meta.rawTitle.length,
      desc,
      descLen: desc == null ? null : desc.length,
      descRawLen: descRaw == null ? null : descRaw.length,
      canonical: meta.canonical == null ? null : decodeEntities(meta.canonical),
      ogImage: m["og:image"] ? decodeEntities(m["og:image"]) : null,
      ogType: m["og:type"] || null,
      ogSiteName: m["og:site_name"] || null,
      twitterCard: m["twitter:card"] || null,
      twitterImage: m["twitter:image"] ? decodeEntities(m["twitter:image"]) : null,
      twitterImageAlt: m["twitter:image:alt"] || null,
      h1Count: levels.filter((l) => l === 1).length,
      h1Text: htmlToText(h1Html).slice(0, 120),
      headingBeforeH1: firstH1 > 0 ? `h${levels[0]}` : null,
      headingJump: jump,
      textFull: textFull.length,
      textMinusHidden: textMinusHidden.length,
      textMinusOpacity: textMinusOpacity.length,
      hiddenEls: countTags(content, hasHiddenAttr),
      untilFoundEls: countTags(content, isUntilFound),
      detailsEls: countTags(content, (a, t) => t === "details"),
      opacityZeroEls: countTags(content, hasInlineOpacityZero),
      noscriptOpacityOverride: /<noscript\b[^>]*>[\s\S]*?opacity\s*:\s*1\s*!important[\s\S]*?<\/noscript>/i.test(html),
      scriptBytes: [...html.matchAll(/<script\b[\s\S]*?<\/script\s*>/gi)].reduce((n, x) => n + Buffer.byteLength(x[0]), 0),
      ldTypes,
      ldInvalid: blocks.filter((b) => b.__invalid).length,
      ldUsesId: /"@id"\s*:/.test(html),
      areaServed: [...new Set(placeNames(deepValues(entities, "areaServed")))],
      faq,
    },
  };
}

async function auditPage(path, depth) {
  const url = ORIGIN + path;
  const r = await get(url, { redirect: "manual", body: "html" });
  const row = { path, depth, status: r.status, bytes: r.bytes, type: r.type };
  const empty = { row, links: [], unhiddenLinks: [], withQuery: [], textFull: "" };
  if (r.status === "ERR") { row.error = r.error; return empty; }
  if (r.status >= 300 && r.status < 400) {
    row.location = r.headers.location || "";
    try {
      const u = new URL(row.location, url);
      if (u.origin === ORIGIN) { empty.links = [normPath(u.pathname)]; empty.unhiddenLinks = empty.links; }
    } catch {}
    return empty;
  }
  if (r.status >= 400 || !/html/i.test(r.type)) return empty;
  const a = analyse(r.body, url, path);
  Object.assign(row, a.row);
  return { row, links: a.links, unhiddenLinks: a.unhiddenLinks, withQuery: a.withQuery, textFull: a.textFull };
}

// ------------------------------------------------------------------ robots
function parseRobots(txt) {
  const groups = [];
  const sitemaps = [];
  let cur = null;
  let lastWasAgent = false;
  for (let line of txt.split(/\r?\n/)) {
    line = line.replace(/#.*/, "").trim();
    const i = line.indexOf(":");
    if (!line || i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const val = line.slice(i + 1).trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else if (key === "sitemap") {
      sitemaps.push(val);
    } else {
      lastWasAgent = false;
      if (cur && (key === "allow" || key === "disallow")) cur.rules.push({ type: key, path: val });
    }
  }
  return { groups, sitemaps };
}

// ------------------------------------------------------------------ output
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : "0.0");
const fmt = (n) => Number(n).toLocaleString("en-US");
function listSome(items, n = 5, indent = "     ") {
  items.slice(0, n).forEach((x) => console.log(`${indent}${x}`));
  if (items.length > n) console.log(`${indent}...and ${items.length - n} more`);
}
function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// -------------------------------------------------------------------- main
(async () => {
  console.log(`\n=== AEO crawl audit: ${ORIGIN} ===`);
  console.log(`    max ${MAX} pages, concurrency ${CONCURRENCY}, title budget ${TITLE_BUDGET}, description budget ${DESC_BUDGET}`);
  if (CONCURRENCY_ASKED > CONCURRENCY) console.log(`    (concurrency ${CONCURRENCY_ASKED} requested, capped at ${CONCURRENCY})`);
  console.log("");

  // ---- 1. Can the crawlers get in at all? -------------------------------
  console.log("1. CRAWLER ACCESS (a 403 here is the whole engagement)");
  const access = [];
  for (const [name, ua] of CRAWLER_UAS) {
    const r = await get(ORIGIN + "/", { ua });
    access.push([name, r]);
    console.log(`   ${name.padEnd(14)} ${String(r.status).padEnd(5)} ${String(fmt(r.bytes)).padStart(10)} bytes${r.error ? "  " + r.error : ""}`);
  }
  const home = access[0][1];
  if (home.status === "ERR") {
    console.error(`\ncould not reach ${ORIGIN}/ as GPTBot: ${home.error}`);
    process.exit(2);
  }
  const sameStatus = access.every(([, r]) => r.status === home.status);
  const sameBytes = access.every(([, r]) => r.bytes === home.bytes);
  console.log(`   same status for every UA: ${sameStatus ? "yes" : "NO"}; same byte length: ${sameBytes ? "yes" : "no (check for cloaking, or per-request nonces)"}`);
  if (access.some(([, r]) => r.status === 403)) console.log("   ! a 403 for some UAs: bot management or a WAF is blocking them");

  // ---- 2. robots / sitemap / llms ---------------------------------------
  console.log("\n2. CONTROL FILES");
  const robots = await get(ORIGIN + "/robots.txt", { body: "all" });
  const parsed = robots.status === 200 ? parseRobots(robots.body) : { groups: [], sitemaps: [] };
  console.log(`   robots.txt   ${robots.status}  ${fmt(robots.bytes)} bytes, ${parsed.groups.length} user-agent groups`);
  for (const bot of ["GPTBot", "ClaudeBot", "PerplexityBot", "Google-Extended", "OAI-SearchBot"]) {
    if (!robots.body.includes(bot)) console.log(`   - robots.txt does not name ${bot} (it falls under the * group)`);
  }
  const star = parsed.groups.find((g) => g.agents.includes("*"));
  for (const bot of AI_BOTS) {
    const g = parsed.groups.find((x) => x.agents.includes(bot.toLowerCase())) || star;
    if (!g) continue;
    const blocksAll = g.rules.some((r) => r.type === "disallow" && r.path === "/");
    const allowsAll = g.rules.some((r) => r.type === "allow" && r.path === "/");
    if (blocksAll && !allowsAll) console.log(`   ! ${bot} is disallowed from the whole site`);
  }
  // Robots groups do NOT inherit from "*". A Disallow in the * group does not
  // apply to any crawler that has its own named group.
  if (star) {
    const named = parsed.groups.filter((g) => !g.agents.includes("*"));
    for (const rule of star.rules.filter((r) => r.type === "disallow" && r.path)) {
      const missing = named.filter((g) => !g.rules.some((r) => r.type === "disallow" && r.path === rule.path));
      if (missing.length) {
        const agents = missing.flatMap((g) => g.agents);
        console.log(`   ! "Disallow: ${rule.path}" in the * group does not apply to ${missing.length} named group(s) (${agents.slice(0, 6).join(", ")}${agents.length > 6 ? ", ..." : ""}): robots groups do not inherit`);
      }
    }
  }

  let sitemapUrls = [];
  let lastmods = [];
  let missingLastmod = 0;
  const sitemapSources = ["/sitemap.xml", ...parsed.sitemaps.filter((s) => !/\/sitemap\.xml$/i.test(s))];
  let sitemapStatus = null;
  const fetchSitemap = async (loc, level = 0) => {
    const r = await get(loc.startsWith("http") ? loc : ORIGIN + loc, { body: "all" });
    if (sitemapStatus === null) sitemapStatus = r.status;
    if (r.status !== 200) return;
    if (/<sitemapindex\b/i.test(r.body) && level === 0) {
      const children = [...r.body.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)].map((x) => decodeEntities(x[1]));
      for (const c of children.slice(0, 50)) await fetchSitemap(c, 1);
      return;
    }
    for (const u of r.body.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
      const loc = (u[1].match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i) || [])[1];
      const lm = (u[1].match(/<lastmod>\s*([\s\S]*?)\s*<\/lastmod>/i) || [])[1];
      if (loc) sitemapUrls.push(decodeEntities(loc));
      if (lm) lastmods.push(lm);
      else missingLastmod++;
    }
  };
  for (const s of sitemapSources) {
    await fetchSitemap(s);
    if (sitemapUrls.length) break;
  }
  const offHost = sitemapUrls.filter((u) => { try { return new URL(u).host !== HOST; } catch { return true; } });
  console.log(`   sitemap      ${sitemapStatus}  ${fmt(sitemapUrls.length)} URLs${offHost.length ? `, ${offHost.length} on another host (e.g. ${offHost[0]})` : ""}`);
  const distinctLastmod = [...new Set(lastmods)];
  if (sitemapUrls.length) {
    console.log(`   lastmod: ${distinctLastmod.length} distinct value(s), ${missingLastmod} URL(s) without one`);
    if (distinctLastmod.length === 1 && lastmods.length > 1) {
      console.log(`   ? every URL shares one lastmod (${distinctLastmod[0]}). Find out which it is:`);
      console.log("     a hardcoded or build-time date (tells crawlers nothing true), or a genuine day when every page changed");
    }
  }
  const llms = await get(ORIGIN + "/llms.txt", { body: "all" });
  const llmsLinks = llms.status === 200 ? (llms.body.match(/\]\((https?:\/\/[^)]+|\/[^)]*)\)/g) || []).length : 0;
  console.log(`   llms.txt     ${llms.status}  ${fmt(llms.bytes)} bytes${llms.status === 200 ? `, ${llmsLinks} markdown links` : ""}`);

  // ---- 3. Host / URL variants -------------------------------------------
  console.log("\n3. URL VARIANTS (duplicate-content risk)");
  const isLocal = /^(localhost|127\.|\[::1\]|\d+\.\d+\.\d+\.\d+)/.test(BASE_URL.hostname);
  if (!isLocal) {
    const altHost = HOST.startsWith("www.") ? HOST.slice(4) : "www." + HOST;
    const alt = await get(`https://${altHost}/`, { redirect: "manual", body: "none" });
    console.log(`   https://${altHost}/ -> ${alt.status} ${alt.headers.location || (alt.error ? alt.error : "(no redirect)")}`);
    if (alt.status === 200) console.log(`   ! ${altHost} serves 200: the whole site exists on two hostnames`);
    const http = await get(`http://${HOST}/`, { redirect: "manual", body: "none" });
    console.log(`   http://${HOST}/ -> ${http.status} ${http.headers.location || (http.error ? http.error : "(no redirect)")}`);
    if (http.status === 200) console.log("   ! plain http serves 200 instead of redirecting to https");
  } else {
    console.log("   (skipped for a local host)");
  }
  const homeLinks = extractLinks(contentHtml(home.body), ORIGIN + "/").links.filter((p) => p !== "/");
  if (homeLinks.length) {
    const probe = homeLinks[0] + "/";
    const slash = await get(ORIGIN + probe, { redirect: "manual", body: "none" });
    console.log(`   ${probe} (trailing slash) -> ${slash.status} ${slash.headers.location || ""}`);
    if (slash.status === 200) console.log("   ! trailing-slash and bare paths both serve 200: check the canonical tag carries the difference");
  }

  // ---- 4. Homepage extraction -------------------------------------------
  console.log("\n4. WHAT SURVIVES WITHOUT JAVASCRIPT (homepage, as GPTBot)");
  const h = analyse(home.body, ORIGIN + "/", "/").row;
  console.log(`   response ${fmt(home.bytes)} bytes, of which ${fmt(h.scriptBytes)} (${pct(h.scriptBytes, home.bytes)}%) is inside <script>`);
  console.log(`   text, full (tags stripped):          ${fmt(h.textFull)} chars`);
  console.log(`   text, minus hidden subtrees:         ${fmt(h.textMinusHidden)} chars (${pct(h.textMinusHidden, h.textFull)}% kept)`);
  console.log(`   text, minus inline opacity:0:        ${fmt(h.textMinusOpacity)} chars (${pct(h.textMinusOpacity, h.textFull)}% kept)`);
  console.log(`   elements with hidden: ${h.hiddenEls} (hidden="until-found": ${h.untilFoundEls}), <details>: ${h.detailsEls}, inline opacity:0: ${h.opacityZeroEls}`);
  if (h.opacityZeroEls && h.textMinusOpacity < h.textFull * 0.2) {
    console.log(`   ! inline opacity:0 wraps most of the page: without JS it renders blank. <noscript> override: ${h.noscriptOpacityOverride ? "present (covers readers with JS disabled)" : "ABSENT"}`);
  }
  if (h.h1Count === 0) console.log("   ! no <h1> in the server HTML");
  else {
    console.log(`   h1: "${h.h1Text.slice(0, 80)}"${h.h1Count > 1 ? ` (+${h.h1Count - 1} more h1)` : ""}`);
    if (h.h1Text.length > 12 && !h.h1Text.includes(" ")) console.log("   ! h1 has NO word boundaries (per-word animation spans?)");
  }
  if (/(^|[^\d.,])0\s*%/.test(htmlToText(contentHtml(home.body)))) console.log("   ! a '0%' appears in the text: check for animated counters serving their start value");
  console.log(`   json-ld types: ${h.ldTypes.join(", ") || "none"}${h.ldInvalid ? `, ${h.ldInvalid} INVALID block(s)` : ""}`);
  console.log(`   og:image: ${h.ogImage || "MISSING"}`);

  // ---- 5. Crawl: link graph vs sitemap ----------------------------------
  console.log(`\n5. CRAWL AND LINK GRAPH (following real <a href> in raw HTML, no JS)`);
  const rows = new Map();
  const texts = new Map();
  const depthOf = new Map([["/", 0]]);
  const inbound = new Map();
  const unhiddenInbound = new Map();
  const queryLinks = new Set();
  let frontier = ["/"];
  let fetched = 0;
  const record = (res, path) => {
    rows.set(path, res.row);
    if (res.textFull) texts.set(path, res.textFull);
    res.withQuery.forEach((q) => queryLinks.add(q));
    for (const l of res.links) if (l !== path) (inbound.get(l) || inbound.set(l, new Set()).get(l)).add(path);
    for (const l of res.unhiddenLinks) if (l !== path) (unhiddenInbound.get(l) || unhiddenInbound.set(l, new Set()).get(l)).add(path);
  };
  // Level-synchronous BFS, so click depth is exact even with parallel fetches.
  while (frontier.length && fetched < MAX) {
    const batch = frontier.slice(0, MAX - fetched);
    fetched += batch.length;
    const next = [];
    await pool(batch, CONCURRENCY, async (path) => {
      const res = await auditPage(path, depthOf.get(path));
      record(res, path);
      for (const l of res.links) {
        if (!depthOf.has(l)) { depthOf.set(l, depthOf.get(path) + 1); next.push(l); }
      }
    });
    frontier = next;
  }
  const sitemapPaths = [...new Set(sitemapUrls.map((u) => { try { return normPath(new URL(u).pathname); } catch { return u; } }))];
  const orphans = sitemapPaths.filter((p) => !depthOf.has(p));
  const orphanBudget = Math.max(0, MAX - fetched);
  await pool(orphans.slice(0, orphanBudget), CONCURRENCY, async (path) => record(await auditPage(path, null), path));
  const unfetched = [...depthOf.keys()].filter((p) => !rows.has(p));

  // Sorted, so output order does not depend on which parallel fetch finished first.
  const all = [...rows.values()].sort((a, b) => a.path.localeCompare(b.path));
  const byClass = (lo, hi) => all.filter((r) => typeof r.status === "number" && r.status >= lo && r.status < hi).length;
  console.log(`   fetched ${fmt(all.length)} URLs: ${byClass(200, 300)} 2xx, ${byClass(300, 400)} 3xx, ${byClass(400, 500)} 4xx, ${byClass(500, 600)} 5xx, ${all.filter((r) => r.status === "ERR").length} errors`);
  listSome(all.filter((r) => r.status === "ERR" || r.status >= 300).map((r) => `${r.status} ${r.path}${r.location ? " -> " + r.location : ""}${r.error ? " " + r.error : ""}`), 8);
  if (unfetched.length) console.log(`   ! ${unfetched.length} discovered URLs not fetched (--max ${MAX} reached)`);
  const depths = all.filter((r) => r.depth !== null && r.depth !== undefined).map((r) => r.depth);
  const hist = {};
  depths.forEach((d) => { hist[d] = (hist[d] || 0) + 1; });
  console.log(`   click depth: max ${Math.max(0, ...depths)}, median ${median(depths)} (${Object.entries(hist).map(([d, n]) => `${n} at ${d}`).join(", ")})`);
  const sitemapSet = new Set(sitemapPaths);
  const pages = all.filter((r) => r.status === 200 && r.textFull !== undefined);
  if (sitemapUrls.length) {
    console.log(`   in sitemap but NOT reachable by links (orphans): ${orphans.length}`);
    listSome(orphans.map((o) => `orphan: ${o}`), 10);
    const notInSitemap = pages.filter((r) => !sitemapSet.has(r.path)).map((r) => r.path);
    console.log(`   reachable 200 pages NOT in the sitemap: ${notInSitemap.length}`);
    listSome(notInSitemap, 10);
  } else {
    console.log("   ! no sitemap URLs found, orphans cannot be computed");
  }
  if (queryLinks.size) {
    console.log(`   ! ${queryLinks.size} distinct internal links carry a query string (each is a separate URL to a crawler):`);
    listSome([...queryLinks], 3);
  }
  const inboundCounts = pages.filter((r) => r.path !== "/").map((r) => (inbound.get(r.path) || new Set()).size);
  if (inboundCounts.length) {
    const low = inboundCounts.filter((n) => n <= 2).length;
    console.log(`   inbound links per page (distinct linking pages): median ${median(inboundCounts)}; ${low} pages have 2 or fewer`);
  }
  const hiddenOnly = pages.filter((r) => r.path !== "/" && (inbound.get(r.path) || new Set()).size > 0 && !(unhiddenInbound.get(r.path) || new Set()).size).map((r) => r.path);
  if (hiddenOnly.length) {
    console.log(`   ! ${hiddenOnly.length} pages are linked ONLY from inside hidden subtrees:`);
    listSome(hiddenOnly, 5);
  }

  // ---- 6. Metadata --------------------------------------------------------
  console.log(`\n6. METADATA (${pages.length} HTML pages, lengths measured AFTER decoding entities)`);
  const longT = pages.filter((r) => r.titleLen > TITLE_BUDGET);
  const longD = pages.filter((r) => r.descLen > DESC_BUDGET);
  const rawLongT = pages.filter((r) => r.titleRawLen > TITLE_BUDGET).length;
  const rawLongD = pages.filter((r) => r.descRawLen > DESC_BUDGET).length;
  const maxOf = (arr, k) => arr.reduce((mx, r) => Math.max(mx, r[k] || 0), 0);
  console.log(`   titles over ${TITLE_BUDGET}: ${longT.length} (longest ${maxOf(pages, "titleLen")}); a raw undecoded count would say ${rawLongT}`);
  listSome(longT.sort((a, b) => b.titleLen - a.titleLen).map((r) => `${r.titleLen}  ${r.path}  ${r.title}`), 5);
  console.log(`   descriptions over ${DESC_BUDGET}: ${longD.length} (longest ${maxOf(pages, "descLen")}); a raw undecoded count would say ${rawLongD}`);
  listSome(longD.sort((a, b) => b.descLen - a.descLen).map((r) => `${r.descLen}  ${r.path}`), 5);
  const noT = pages.filter((r) => !r.title).map((r) => r.path);
  const noD = pages.filter((r) => !r.desc).map((r) => r.path);
  console.log(`   missing title: ${noT.length}; missing description: ${noD.length}`);
  listSome([...noT.map((p) => "no title: " + p), ...noD.map((p) => "no description: " + p)], 5);
  const dups = (k) => {
    const map = new Map();
    pages.forEach((r) => { if (r[k]) map.set(r[k], [...(map.get(r[k]) || []), r.path]); });
    return [...map.entries()].filter(([, v]) => v.length > 1);
  };
  const dupT = dups("title");
  const dupD = dups("desc");
  console.log(`   duplicate titles: ${dupT.length}; duplicate descriptions: ${dupD.length}`);
  listSome(dupT.map(([t, v]) => `x${v.length} "${t.slice(0, 60)}" e.g. ${v.slice(0, 2).join(", ")}`), 3);
  listSome(dupD.map(([, v]) => `x${v.length} description, e.g. ${v.slice(0, 3).join(", ")}`), 3);
  const cutD = pages.filter((r) => r.desc && unbalanced(r.desc));
  console.log(`   descriptions ending inside an unmatched bracket or quote: ${cutD.length}`);
  listSome(cutD.map((r) => `${r.path}  "...${r.desc.slice(-60)}"`), 3);
  const canonFaults = pages
    .map((r) => {
      if (!r.canonical) return `${r.path}: missing`;
      try {
        const u = new URL(r.canonical, ORIGIN + r.path);
        if (u.host !== HOST) return `${r.path}: points at another host (${u.host})`;
        if (normPath(u.pathname) !== r.path) return `${r.path}: points at ${normPath(u.pathname)}`;
      } catch { return `${r.path}: unparseable`; }
      return null;
    })
    .filter(Boolean);
  console.log(`   canonical faults (missing, other host, or not self): ${canonFaults.length}`);
  listSome(canonFaults, 5);
  const noOg = pages.filter((r) => !r.ogImage).map((r) => r.path);
  const ogCount = new Map();
  pages.forEach((r) => { if (r.ogImage) ogCount.set(r.ogImage, (ogCount.get(r.ogImage) || 0) + 1); });
  console.log(`   og:image missing: ${noOg.length}; og:type missing: ${pages.filter((r) => !r.ogType).length}; og:site_name missing: ${pages.filter((r) => !r.ogSiteName).length}`);
  listSome(noOg, 3);
  console.log(`   distinct og:image URLs: ${ogCount.size}; most used:`);
  listSome([...ogCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([u, n]) => `${n} pages  ${u}`), 3);
  const noAlt = pages.filter((r) => r.twitterImage && !r.twitterImageAlt).length;
  console.log(`   twitter:card values: ${[...new Set(pages.map((r) => r.twitterCard || "(none)"))].join(", ")}; pages with twitter:image but no twitter:image:alt: ${noAlt}`);

  // ---- 7. Hidden content ---------------------------------------------------
  console.log("\n7. CONTENT A DOM-AWARE PARSER DROPS (hidden attribute, nesting honoured)");
  const sum = (k) => pages.reduce((n, r) => n + (r[k] || 0), 0);
  const full = sum("textFull");
  const unhidden = sum("textMinusHidden");
  console.log(`   site-wide text: full ${fmt(full)} chars, minus hidden ${fmt(unhidden)} chars; ${pct(full - unhidden, full)}% sits inside hidden subtrees`);
  console.log(`   elements with a hidden attribute: ${fmt(sum("hiddenEls"))}; of those hidden="until-found": ${fmt(sum("untilFoundEls"))}; <details>: ${fmt(sum("detailsEls"))}`);
  if (sum("hiddenEls") && !sum("untilFoundEls")) {
    console.log('   note: 0 until-found in the SERVER HTML. React serialises hidden only as a boolean, so a component that');
    console.log('         sets hidden="until-found" (e.g. hiddenUntilFound) ships plain hidden="" and upgrades after hydration.');
  }
  const worst = pages.filter((r) => r.textFull >= 500).sort((a, b) => a.textMinusHidden / a.textFull - b.textMinusHidden / b.textFull);
  console.log("   lowest share kept (full -> minus hidden):");
  listSome(worst.map((r) => `${pct(r.textMinusHidden, r.textFull).padStart(5)}%  ${fmt(r.textFull).padStart(7)} -> ${fmt(r.textMinusHidden).padStart(7)}  ${r.path}`), 8);
  const blankNoJs = pages.filter((r) => r.opacityZeroEls && r.textMinusOpacity < r.textFull * 0.2);
  console.log(`   pages where inline opacity:0 hides over 80% of the text: ${blankNoJs.length}; of those with a <noscript> opacity override: ${blankNoJs.filter((r) => r.noscriptOpacityOverride).length}`);
  if (blankNoJs.length) console.log(`     e.g. ${blankNoJs[0].path}: ${fmt(blankNoJs[0].textFull)} -> ${fmt(blankNoJs[0].textMinusOpacity)} chars`);

  // ---- 8. Structured data and claims ---------------------------------------
  console.log("\n8. STRUCTURED DATA");
  const typeCount = new Map();
  pages.forEach((r) => (r.ldTypes || []).forEach((t) => typeCount.set(t, (typeCount.get(t) || 0) + 1)));
  console.log(`   pages carrying each @type: ${[...typeCount.entries()].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(", ") || "none"}`);
  const invalid = pages.filter((r) => r.ldInvalid).map((r) => r.path);
  console.log(`   pages with an invalid JSON-LD block: ${invalid.length}`);
  listSome(invalid, 5);
  console.log(`   pages whose JSON-LD uses @id (entity linking): ${pages.filter((r) => r.ldUsesId).length} of ${pages.filter((r) => r.ldTypes && r.ldTypes.length).length}`);
  const faqPages = pages.filter((r) => r.faq && r.faq.questions);
  for (const r of faqPages) {
    console.log(`   FAQPage on ${r.path}: ${r.faq.questions} answers; in page text ${r.faq.inFull}; outside hidden subtrees ${r.faq.inMinusHidden}`);
    listSome(r.faq.absent.map((q) => `answer not in page text: ${q}`), 5, "       ");
  }
  // Every machine-readable claim needs visible copy behind it.
  const areas = new Map();
  pages.forEach((r) => (r.areaServed || []).forEach((a) => areas.set(a, (areas.get(a) || 0) + 1)));
  for (const [area, n] of areas) {
    const inCopy = [...texts.values()].filter((t) => t.toLowerCase().includes(area.toLowerCase())).length;
    console.log(`   areaServed "${area}": asserted on ${n} pages, appears in the copy of ${inCopy} pages${inCopy ? "" : "  ! a markup claim the page never makes"}`);
  }

  // ---- 9. Headings ------------------------------------------------------------
  console.log("\n9. HEADINGS");
  const noH1 = pages.filter((r) => r.h1Count === 0).map((r) => r.path);
  const multiH1 = pages.filter((r) => r.h1Count > 1).map((r) => `${r.path} (${r.h1Count})`);
  const beforeH1 = pages.filter((r) => r.headingBeforeH1).map((r) => `${r.path} (${r.headingBeforeH1} first)`);
  const jumps = pages.filter((r) => r.headingJump).map((r) => `${r.path} (${r.headingJump})`);
  console.log(`   no h1: ${noH1.length}; more than one h1: ${multiH1.length}; a heading before the h1: ${beforeH1.length}; skipped level: ${jumps.length}`);
  listSome([...noH1.map((p) => "no h1: " + p), ...multiH1.map((p) => "multiple h1: " + p), ...beforeH1.map((p) => "before h1: " + p)], 6);
  listSome(jumps.map((p) => "skipped level: " + p), 4);

  // ---- 10. Payload ------------------------------------------------------------
  console.log("\n10. PAYLOAD (HTML document size, decompressed)");
  const heavy = pages.filter((r) => r.bytes > PAGE_KB * 1024);
  console.log(`   pages over ${PAGE_KB} KB: ${heavy.length}`);
  pages
    .slice()
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .forEach((r) => console.log(`     ${fmt(r.bytes).padStart(10)} bytes, ${pct(r.scriptBytes, r.bytes)}% inside <script>  ${r.path}`));

  // ---- 11. Error handling ------------------------------------------------------
  console.log("\n11. ERROR HANDLING");
  const section = (all.find((r) => r.path.split("/").length > 2) || {}).path;
  const probes = ["/this-does-not-exist-xyz"];
  if (section) probes.push(`/${section.split("/")[1]}/not-a-real-thing-xyz`);
  for (const p of probes) {
    const r = await get(ORIGIN + p);
    const content = contentHtml(r.body);
    const anchors = (content.match(/<a\b[^>]*href=/gi) || []).length;
    console.log(`   ${p} -> ${r.status}, ${fmt(htmlToText(content).length)} chars, ${anchors} anchors`);
    if (r.status === 200) console.log("     ! soft 404: returns 200 for content that does not exist");
    if (r.status === 404 && anchors < 5) console.log("     ! 404 body is a dead end (fewer than 5 links)");
  }

  // ---- 12. Save / compare --------------------------------------------------------
  let regressions = 0;
  if (BASELINE) {
    console.log(`\n12. COMPARED WITH ${BASELINE}`);
    const base = JSON.parse(fs.readFileSync(BASELINE, "utf8"));
    const prev = new Map((base.pages || []).map((r) => [r.path, r]));
    const lost = [];
    const statusChanged = [];
    const drops = [];
    let titleChanged = 0;
    let descChanged = 0;
    for (const [p, old] of prev) {
      const cur = rows.get(p);
      if (!cur) { if (old.status === 200) lost.push(p); continue; }
      if (old.status !== cur.status) statusChanged.push(`${p}: ${old.status} -> ${cur.status}`);
      if (old.status !== 200 || cur.status !== 200) continue;
      for (const k of ["textFull", "textMinusHidden"]) {
        if (old[k] >= 200 && cur[k] < old[k] * 0.9) drops.push(`${p}: ${k} ${fmt(old[k])} -> ${fmt(cur[k])}`);
      }
      if (old.title !== cur.title) titleChanged++;
      if (old.desc !== cur.desc) descChanged++;
    }
    const added = [...rows.keys()].filter((p) => !prev.has(p));
    console.log(`   baseline ${prev.size} URLs (${base.date || "undated"}); now ${rows.size}; new ${added.length}`);
    console.log(`   no longer found: ${lost.length}; status changed: ${statusChanged.length}; text dropped by over 10%: ${drops.length}`);
    listSome(lost.map((p) => "gone: " + p), 5);
    listSome(statusChanged, 5);
    listSome(drops, 8);
    console.log(`   titles changed: ${titleChanged}; descriptions changed: ${descChanged} (changes, not necessarily regressions)`);
    regressions = lost.length + statusChanged.filter((s) => /-> (?!200)/.test(s)).length + drops.length;
  }
  if (OUT) {
    fs.writeFileSync(OUT, JSON.stringify({ origin: ORIGIN, date: new Date().toISOString(), pages: all }, null, 1));
    console.log(`\nsaved ${all.length} rows to ${OUT} (pass it to --baseline on the next run)`);
  }

  console.log("\nDone. Output is a starting point, not a verdict: confirm each finding before it goes in a report.\n");
  process.exit(regressions ? 1 : 0);
})().catch((e) => {
  console.error(`\ncrawl-audit crashed: ${e && e.stack ? e.stack : e}`);
  process.exit(2);
});
