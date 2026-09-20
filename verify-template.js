/**
 * Verification suite template. Copy per client, add the client's own fixes in
 * clientChecks() at the bottom, and hand the finished file over with the
 * deliverable. The generic checks above it run unchanged on any site.
 *
 *   node verify-template.js                          # against http://localhost:3000
 *   node verify-template.js https://client.com
 *   VERIFY_BASE=https://client.com node verify-template.js
 *
 * Settings (env vars, all optional):
 *   VERIFY_BASE         origin to test (or the first argument). Default http://localhost:3000
 *   VERIFY_PATHS        comma-separated paths to check. Default: every URL in
 *                       /sitemap.xml, mapped onto VERIFY_BASE (so a production
 *                       sitemap can drive a localhost run)
 *   VERIFY_MAX_PAGES    most pages to check (default 2000)
 *   VERIFY_CONCURRENCY  parallel requests, capped at 8 (default 6)
 *   VERIFY_TITLE_MAX    title budget, measured after decoding entities (default 60)
 *   VERIFY_DESC_MAX     description budget, same (default 158)
 *   VERIFY_PAGE_KB      fail any HTML document larger than this (default 500)
 *   VERIFY_BANNED_HEX   comma-separated UTF-8 byte sequences that must not appear
 *                       in any page. Default e28094 (U+2014, the em dash).
 *                       Set to "none" to switch the check off.
 *
 * Rules that make this worth having:
 *   1. Put the BEFORE number in the assertion label. It becomes a report line.
 *   2. Assert on raw HTML with a crawler UA, scripts stripped, entities decoded.
 *   3. Where content must be readable, assert it is present both after tag
 *      stripping AND after removing hidden subtrees (expectText does both).
 *      Tag stripping alone once reported collapsed-accordion content as
 *      readable when the server HTML shipped it inside hidden="".
 *   4. Include regression checks, not just the new fixes.
 *   5. Run it against production after deploy. Local passing is not shipped.
 *
 * Exit codes: 0 every check passed (WARN lines do not fail the run);
 * 1 at least one FAIL; 2 could not run. Read the code from the process itself:
 * `node verify-template.js | tail` reports tail's exit code, not this one.
 * No dependencies, Node 18+ (global fetch).
 */

"use strict";

const BASE = (process.argv[2] || process.env.VERIFY_BASE || "http://localhost:3000").replace(/\/+$/, "");
const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
const int = (k, d) => {
  const n = Number(env(k, d));
  if (!Number.isInteger(n) || n < 1) {
    console.error(`${k} must be a whole number >= 1`);
    process.exit(2);
  }
  return n;
};
const MAX_PAGES = int("VERIFY_MAX_PAGES", 2000);
const CONCURRENCY = Math.min(int("VERIFY_CONCURRENCY", 6), 8);
const TITLE_MAX = int("VERIFY_TITLE_MAX", 60);
const DESC_MAX = int("VERIFY_DESC_MAX", 158);
const PAGE_KB = int("VERIFY_PAGE_KB", 500);
const BANNED_HEX = env("VERIFY_BANNED_HEX", "e28094");
const UA = "GPTBot/1.0 (+https://openai.com/gptbot)";
let ORIGIN;
try {
  ORIGIN = new URL(BASE).origin;
} catch {
  console.error(`not a URL: ${BASE}`);
  process.exit(2);
}

// ------------------------------------------------------------------- fetch
async function get(pathOrUrl, { redirect = "manual" } = {}) {
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : BASE + pathOrUrl;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, redirect, signal: AbortSignal.timeout(30000) });
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, headers: Object.fromEntries(res.headers), buf, body: buf.toString("utf8") };
    } catch (e) {
      if (attempt === 2) return { status: "ERR", headers: {}, buf: Buffer.alloc(0), body: "", error: String((e && e.cause && e.cause.code) || e) };
    }
  }
}
async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    })
  );
}

// -------------------------------------------------------------- HTML text
// Decode in one pass: "&amp;" is 5 characters for 1, and "&amp;lt;" must end
// as "&lt;", not "<". Raw lengths overstate budgets (31 vs a real 21 titles).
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
// Scripts first: framework payloads (e.g. the RSC flight data in
// self.__next_f.push) repeat page text that is NOT in the DOM, and the
// JSON-LD block would otherwise "find" every FAQ answer by itself.
function contentHtml(html) {
  return html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, "");
}
const htmlToText = (h) => decodeEntities(h.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const CURLY_SINGLE = new RegExp("[" + String.fromCharCode(0x2018, 0x2019) + "]", "g");
const CURLY_DOUBLE = new RegExp("[" + String.fromCharCode(0x201c, 0x201d) + "]", "g");
const norm = (s) => s.replace(CURLY_SINGLE, "'").replace(CURLY_DOUBLE, '"').replace(/\s+/g, " ").trim();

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
// The attribute itself, parsed: class="flex hidden" and aria-hidden do not count.
const hasHiddenAttr = (attrs) => attrs.includes("hidden") && parseAttrs(attrs).has("hidden");

// Remove every subtree whose opening tag carries `hidden`, nesting honoured.
// React server rendering writes hidden="until-found" as plain hidden="", so a
// hiddenUntilFound panel is caught here exactly like any other hidden panel.
function stripHidden(html) {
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
      if (!slash && !isVoid && hasHiddenAttr(attrs)) {
        out += html.slice(last, m.index) + " ";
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
  return out + html.slice(stripTag === null ? last : stripStart);
}

function readMeta(content) {
  const t = content.replace(/<svg\b[\s\S]*?<\/svg>/gi, " ").match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const metas = {};
  for (const m of content.matchAll(/<meta\b([^>]*)>/gi)) {
    const a = parseAttrs(m[1]);
    const key = (a.get("name") || a.get("property") || "").toLowerCase();
    if (key && !(key in metas)) metas[key] = a.get("content") ?? "";
  }
  let canonical = null;
  for (const m of content.matchAll(/<link\b([^>]*)>/gi)) {
    const a = parseAttrs(m[1]);
    if ((a.get("rel") || "").toLowerCase().split(/\s+/).includes("canonical")) { canonical = a.get("href") || ""; break; }
  }
  return { rawTitle: t ? t[1].trim() : null, metas, canonical };
}
function jsonLd(html) {
  return [...html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi)].map((m) => {
    try { return JSON.parse(m[1].trim()); } catch (e) { return { __invalid: e.message }; }
  });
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
function areaNames(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => areaNames(n, out));
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "areaServed") [].concat(v).forEach((x) => { if (typeof x === "string") out.push(x); else if (x && typeof x.name === "string") out.push(x.name); });
      else areaNames(v, out);
    }
  }
  return out;
}
function unbalanced(s) {
  const count = (ch) => s.split(ch).length - 1;
  const LDQ = String.fromCharCode(0x201c);
  const RDQ = String.fromCharCode(0x201d);
  return count("(") > count(")") || count("[") > count("]") || count('"') % 2 === 1 || count(LDQ) > count(RDQ);
}

// Decode the image instead of trusting whatever generated it.
function imageInfo(buf) {
  if (buf.length > 29 && buf.toString("hex", 0, 8) === "89504e470d0a1a0a") {
    const colorType = buf[25];
    let tRNS = false;
    let off = 8;
    while (off + 8 <= buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString("ascii", off + 4, off + 8);
      if (type === "tRNS") tRNS = true;
      if (type === "IDAT" || type === "IEND") break;
      off += 12 + len;
    }
    return { format: "PNG", w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), alpha: colorType === 4 || colorType === 6 || tRNS, note: `colour type ${colorType}${tRNS ? " + tRNS" : ""}` };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off++; continue; }
      const marker = buf[off + 1];
      if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { off += marker === 0xff ? 1 : 2; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { format: "JPEG", w: buf.readUInt16BE(off + 7), h: buf.readUInt16BE(off + 5), alpha: false, note: "" };
      }
      off += 2 + buf.readUInt16BE(off + 2);
    }
    return { format: "JPEG", w: 0, h: 0, alpha: false, note: "no frame header found" };
  }
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return { format: "WebP", w: 0, h: 0, alpha: null, note: "dimensions not decoded" };
  return { format: null };
}

// ------------------------------------------------------------------ report
let pass = 0, fail = 0, warned = 0;
function report(level, name, ok, detail, offenders) {
  if (ok) pass++;
  else if (level === "WARN") warned++;
  else fail++;
  const tag = ok ? "PASS" : level;
  console.log(`  ${tag}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok && offenders && offenders.length) {
    offenders.slice(0, 5).forEach((o) => console.log(`          ${o}`));
    if (offenders.length > 5) console.log(`          ...and ${offenders.length - 5} more`);
  }
}
const check = (name, ok, detail, offenders) => report("FAIL", name, ok, detail, offenders);
const warn = (name, ok, detail, offenders) => report("WARN", name, ok, detail, offenders);

// A cached single-page fetch for clientChecks(): raw HTML, script-free HTML,
// full text and text with hidden subtrees removed.
const pageCache = new Map();
async function page(path) {
  if (!pageCache.has(path)) {
    pageCache.set(path, (async () => {
      const r = await get(path, { redirect: "follow" });
      const content = contentHtml(r.body);
      return { ...r, content, text: norm(htmlToText(content)), unhiddenText: norm(htmlToText(stripHidden(content))) };
    })());
  }
  return pageCache.get(path);
}
// Assert a phrase is readable: in the HTML at all, and outside hidden subtrees.
async function expectText(path, phrase, label, { mayBeHidden = false } = {}) {
  const p = await page(path);
  const want = norm(phrase);
  const inText = p.text.includes(want);
  const unhidden = p.unhiddenText.includes(want);
  check(`${label}: present in the HTML text of ${path}`, inText, `status ${p.status}`);
  if (!mayBeHidden) check(`${label}: outside hidden subtrees`, unhidden, inText && !unhidden ? "present, but only inside hidden" : "");
}
const uniqueMatches = (s, re) => [...new Set([...s.matchAll(re)].map((m) => m[1]))];

// ==================================================================== main
(async () => {
  console.log(`\n=== verifying ${BASE} ===\n`);

  // ---- Which pages ----------------------------------------------------------
  console.log("Reachability");
  const robots = await get("/robots.txt", { redirect: "follow" });
  if (robots.status === "ERR") {
    console.error(`  could not reach ${BASE}: ${robots.error}`);
    process.exit(2);
  }
  check("robots.txt returns 200", robots.status === 200, `status ${robots.status}`);
  let paths;
  if (process.env.VERIFY_PATHS) {
    paths = process.env.VERIFY_PATHS.split(",").map((p) => p.trim()).filter(Boolean);
  } else {
    const sm = await get("/sitemap.xml", { redirect: "follow" });
    const locs = [...sm.body.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)].map((m) => decodeEntities(m[1]));
    check("sitemap.xml lists URLs", sm.status === 200 && locs.length > 0, `status ${sm.status}, ${locs.length} URLs`);
    paths = [...new Set(locs.map((u) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return null; } }).filter(Boolean))];
    if (!paths.length) paths = ["/"];
  }
  if (!paths.includes("/")) paths.unshift("/");
  // Site-wide checks (claims backed by copy anywhere on the site) are only
  // conclusive when every page was checked.
  let partial = !!process.env.VERIFY_PATHS;
  if (paths.length > MAX_PAGES) {
    console.log(`  note: ${paths.length} pages listed, checking the first ${MAX_PAGES}`);
    paths = paths.slice(0, MAX_PAGES);
    partial = true;
  }

  // ---- Fetch and measure every page -----------------------------------------
  const rows = [];
  const EXPECT_BANNED = BANNED_HEX.toLowerCase() === "none" ? [] : BANNED_HEX.split(",").map((h) => h.trim()).filter(Boolean).map((hex) => {
    const bytes = Buffer.from(hex, "hex");
    const cp = bytes.toString("utf8").codePointAt(0);
    const named = { 0x2014: "mdash", 0x2013: "ndash", 0x2026: "hellip" }[cp];
    const hex4 = cp.toString(16).padStart(4, "0");
    // The raw bytes, and the same character written as an HTML entity or a JS escape.
    const alt = new RegExp(`&#0*${cp};|&#x0*${cp.toString(16)};${named ? `|&${named};` : ""}|\\\\u${hex4}`, "i");
    return { hex, bytes, alt, label: `U+${hex4.toUpperCase()}` };
  });
  await pool(paths, CONCURRENCY, async (path) => {
    const r = await get(path);
    const row = { path, status: r.status, bytes: r.buf.length, type: r.headers["content-type"] || "", location: r.headers.location };
    rows.push(row);
    if (r.status !== 200 || !/html/i.test(row.type)) return;
    const content = contentHtml(r.body);
    const meta = readMeta(content);
    const mt = meta.metas;
    row.title = meta.rawTitle == null ? null : decodeEntities(meta.rawTitle).replace(/\s+/g, " ").trim();
    row.titleRawLen = meta.rawTitle == null ? 0 : meta.rawTitle.length;
    row.desc = mt.description == null ? null : decodeEntities(mt.description).replace(/\s+/g, " ").trim();
    row.descRawLen = mt.description == null ? 0 : mt.description.length;
    row.canonical = meta.canonical == null ? null : decodeEntities(meta.canonical);
    row.ogImage = mt["og:image"] ? decodeEntities(mt["og:image"]) : null;
    row.ogType = mt["og:type"] || null;
    row.ogSiteName = mt["og:site_name"] || null;
    row.twitterCard = mt["twitter:card"] || null;
    row.twitterImage = mt["twitter:image"] || null;
    row.twitterImageAlt = mt["twitter:image:alt"] || null;
    row.text = norm(htmlToText(content));
    row.unhiddenText = norm(htmlToText(stripHidden(content)));
    const blocks = jsonLd(r.body);
    row.ldInvalid = blocks.filter((b) => b.__invalid).length;
    const entities = topEntities(blocks.filter((b) => !b.__invalid));
    row.areaServed = [...new Set(areaNames(entities))];
    row.faq = [];
    for (const e of entities.filter((x) => typesOf(x).includes("FAQPage"))) {
      for (const q of [].concat(e.mainEntity || [])) {
        const ans = [].concat((q && q.acceptedAnswer) || [])[0];
        const a = norm(htmlToText(String((ans && ans.text) || "")));
        if (a) row.faq.push({ q: String(q.name || "").slice(0, 70), inText: row.text.includes(a), unhidden: row.unhiddenText.includes(a) });
      }
    }
    row.banned = EXPECT_BANNED.map((b) => {
      let n = 0;
      for (let i = r.buf.indexOf(b.bytes); i !== -1; i = r.buf.indexOf(b.bytes, i + 1)) n++;
      return n + (r.body.match(new RegExp(b.alt.source, "gi")) || []).length;
    });
  });
  rows.sort((a, b) => a.path.localeCompare(b.path));
  const html = rows.filter((r) => r.title !== undefined);
  const bad = rows.filter((r) => r.status !== 200);
  check(`every page returns 200 (${rows.length} checked)`, bad.length === 0, `${bad.length} not 200`, bad.map((r) => `${r.status} ${r.path}${r.location ? " -> " + r.location : ""}`));

  // ---- Metadata budgets --------------------------------------------------------
  console.log(`\nMetadata (lengths after decoding HTML entities; ${html.length} HTML pages)`);
  const longT = html.filter((r) => r.title && r.title.length > TITLE_MAX).sort((a, b) => b.title.length - a.title.length);
  const longD = html.filter((r) => r.desc && r.desc.length > DESC_MAX).sort((a, b) => b.desc.length - a.desc.length);
  const maxLen = (k) => html.reduce((m, r) => Math.max(m, r[k] ? r[k].length : 0), 0);
  check("every page has a <title>", html.every((r) => r.title), "", html.filter((r) => !r.title).map((r) => r.path));
  check(`no title over ${TITLE_MAX} characters`, longT.length === 0, `${longT.length} over, longest ${maxLen("title")}; undecoded raw HTML would report ${html.filter((r) => r.titleRawLen > TITLE_MAX).length}`, longT.map((r) => `${r.title.length}  ${r.path}  ${r.title}`));
  check("every page has a meta description", html.every((r) => r.desc), "", html.filter((r) => !r.desc).map((r) => r.path));
  check(`no description over ${DESC_MAX} characters`, longD.length === 0, `${longD.length} over, longest ${maxLen("desc")}; undecoded raw HTML would report ${html.filter((r) => r.descRawLen > DESC_MAX).length}`, longD.map((r) => `${r.desc.length}  ${r.path}`));
  const cut = html.filter((r) => r.desc && unbalanced(r.desc));
  check("no description ends inside an unmatched bracket or quote", cut.length === 0, `${cut.length}`, cut.map((r) => `${r.path}  "...${r.desc.slice(-50)}"`));
  const dup = (k) => {
    const m = new Map();
    html.forEach((r) => r[k] && m.set(r[k], [...(m.get(r[k]) || []), r.path]));
    return [...m.entries()].filter(([, v]) => v.length > 1);
  };
  const dT = dup("title");
  const dD = dup("desc");
  check("no duplicate titles", dT.length === 0, `${dT.length} groups`, dT.map(([t, v]) => `x${v.length} "${t.slice(0, 50)}" e.g. ${v.slice(0, 2).join(", ")}`));
  check("no duplicate descriptions", dD.length === 0, `${dD.length} groups`, dD.map(([, v]) => `x${v.length} e.g. ${v.slice(0, 3).join(", ")}`));
  const canon = html
    .map((r) => {
      if (!r.canonical) return `${r.path}: missing`;
      try {
        const u = new URL(r.canonical, BASE + r.path);
        const want = r.path.replace(/\/+$/, "") || "/";
        if ((u.pathname.replace(/\/+$/, "") || "/") !== want) return `${r.path}: points at ${u.pathname}`;
      } catch { return `${r.path}: unparseable`; }
      return null;
    })
    .filter(Boolean);
  check("every page has a self-referencing canonical", canon.length === 0, `${canon.length} faults`, canon);

  // ---- Link previews ------------------------------------------------------------
  console.log("\nLink previews");
  // A route that defines its own openGraph object replaces the inherited one
  // rather than merging it (Next.js metadata), so image/type/site_name can
  // silently disappear on exactly the routes someone customised.
  check("og:image on every page", html.every((r) => r.ogImage), "", html.filter((r) => !r.ogImage).map((r) => r.path));
  check("og:type on every page", html.every((r) => r.ogType), "", html.filter((r) => !r.ogType).map((r) => r.path));
  check("og:site_name on every page", html.every((r) => r.ogSiteName), "", html.filter((r) => !r.ogSiteName).map((r) => r.path));
  const large = html.some((r) => r.twitterCard === "summary_large_image");
  const images = [...new Set(html.map((r) => r.ogImage).filter(Boolean))];
  const imgRows = [];
  await pool(images.slice(0, 40), CONCURRENCY, async (u) => {
    const abs = new URL(u, BASE).href;
    const r = await get(abs, { redirect: "follow" });
    imgRows.push({ u: abs, r, info: r.status === 200 ? imageInfo(r.buf) : { format: null }, uses: html.filter((x) => x.ogImage === u).length });
  });
  imgRows.sort((a, b) => b.uses - a.uses);
  const broken = imgRows.filter((x) => x.r.status !== 200 || !/^image\//i.test(x.r.headers["content-type"] || "") || !x.info.format);
  check(`every og:image fetches as a decodable image (${imgRows.length} distinct)`, broken.length === 0, "", broken.map((x) => `${x.r.status} ${x.r.headers["content-type"] || ""} ${x.u}`));
  imgRows.slice(0, 3).forEach((x) => x.info.format && console.log(`          ${x.uses} pages: ${x.info.format} ${x.info.w}x${x.info.h} ${x.info.note}, ${x.r.buf.length.toLocaleString("en-US")} bytes  ${x.u}`));
  const alpha = imgRows.filter((x) => x.info.alpha);
  warn("no og:image has an alpha channel (transparency composites unpredictably on dark and light chat backgrounds)", alpha.length === 0, `${alpha.length}`, alpha.map((x) => `${x.info.w}x${x.info.h} ${x.info.note}  ${x.u}`));
  if (large) {
    const narrow = imgRows.filter((x) => x.info.w && x.info.h && x.info.w / x.info.h < 1.5);
    warn("summary_large_image previews are wide (a 2:1 crop of a square image cuts off the top and bottom)", narrow.length === 0, `${narrow.length}`, narrow.map((x) => `${x.info.w}x${x.info.h}  ${x.u}`));
  }
  const noAlt = html.filter((r) => r.twitterImage && !r.twitterImageAlt);
  warn("pages with twitter:image also carry twitter:image:alt", noAlt.length === 0, `${noAlt.length} without`, noAlt.map((r) => r.path));

  // ---- Structured data -------------------------------------------------------------
  console.log("\nStructured data");
  const invalid = html.filter((r) => r.ldInvalid);
  check("every JSON-LD block parses", invalid.length === 0, `${invalid.length} pages`, invalid.map((r) => r.path));
  const faqRows = html.filter((r) => r.faq.length);
  const faqAll = faqRows.flatMap((r) => r.faq.map((f) => ({ ...f, path: r.path })));
  const faqMissing = faqAll.filter((f) => !f.inText);
  const faqHidden = faqAll.filter((f) => f.inText && !f.unhidden);
  if (faqAll.length) {
    check(`every FAQPage acceptedAnswer appears in its page's own text (${faqAll.length} answers)`, faqMissing.length === 0, `${faqMissing.length} missing`, faqMissing.map((f) => `${f.path}: ${f.q}`));
    warn("FAQ answers sit outside hidden subtrees (a parser that honours hidden drops the rest)", faqHidden.length === 0, `${faqHidden.length} of ${faqAll.length} only inside hidden`, faqHidden.map((f) => `${f.path}: ${f.q}`));
  }
  // Every machine-readable claim must be backed by visible copy somewhere.
  const areas = [...new Set(html.flatMap((r) => r.areaServed))];
  const unbacked = areas.filter((a) => !html.some((r) => r.text.toLowerCase().includes(a.toLowerCase())));
  if (areas.length) {
    const label = "every areaServed value in markup also appears in the site's copy";
    const detail = `${areas.length} values${partial ? `; only ${html.length} pages checked, so a WARN not a FAIL` : ""}`;
    const offenders = unbacked.map((a) => `"${a}" is asserted in markup and never said on any page checked`);
    (partial ? warn : check)(label, unbacked.length === 0, detail, offenders);
  }

  // ---- House rules and payload ------------------------------------------------------
  console.log("\nHouse rules and payload");
  EXPECT_BANNED.forEach((b, i) => {
    const hits = html.filter((r) => r.banned[i]);
    check(`no ${b.label} (bytes ${b.hex}, or its entity or escape) in any page`, hits.length === 0, `${hits.length} pages`, hits.map((r) => `${r.banned[i]}x  ${r.path}`));
  });
  const heavy = html.filter((r) => r.bytes > PAGE_KB * 1024).sort((a, b) => b.bytes - a.bytes);
  const biggest = html.reduce((m, r) => (r.bytes > m.bytes ? r : m), { bytes: 0, path: "" });
  check(`no HTML document over ${PAGE_KB} KB`, heavy.length === 0, `largest ${biggest.bytes.toLocaleString("en-US")} bytes at ${biggest.path}`, heavy.map((r) => `${r.bytes.toLocaleString("en-US")}  ${r.path}`));

  // ---- Regression --------------------------------------------------------------------
  console.log("\nRegression (things that already worked must still work)");
  const home = rows.find((r) => r.path === "/");
  check("homepage 200", home && home.status === 200, `status ${home && home.status}`);
  const bogus = await get("/definitely-not-a-real-page-xyz");
  const bogusAnchors = (contentHtml(bogus.body).match(/<a\b[^>]*href=/gi) || []).length;
  check("a bogus URL returns a real 404 with recovery links", bogus.status === 404 && bogusAnchors >= 5, `status ${bogus.status}, ${bogusAnchors} anchors`);

  // ---- Client-specific ---------------------------------------------------------------
  console.log("\nClient-specific checks");
  const before = pass + fail + warned;
  await clientChecks();
  if (pass + fail + warned === before) console.log("  (none yet: add the client's own fixes in clientChecks())");

  console.log(`\n=== ${pass} passed, ${fail} failed, ${warned} warnings ===\n`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error(`verify crashed: ${e && e.stack ? e.stack : e}`);
  process.exit(2);
});

// =========================================================== CLIENT CHECKS
// Replace these examples with the client's actual fixes. Each label carries the
// before-number so the output doubles as report evidence. Uncomment to use.
async function clientChecks() {
  // Content that used to be missing from the HTML:
  //   const listing = await page("/our-work");
  //   const items = uniqueMatches(listing.content, /href="\/our-work\/([a-z0-9-]+)"/g);
  //   check("all 29 items linked in raw HTML (was 15)", items.length === 29, `${items.length} anchors`);
  //
  // Content in a collapsed accordion or tab. expectText checks BOTH that it is
  // in the HTML and that it survives removal of hidden subtrees. A panel that
  // uses hiddenUntilFound passes the first and fails the second under React
  // server rendering; render it in a <details> element, visibly, or open.
  //   await expectText("/services/some-service", "EXPECTED PHRASE FROM THE PANEL", "architecture outline readable");
  //
  // A false statement in the HTML (an animated counter serving its start value):
  //   const home = await page("/");
  //   check("stat band shows real numbers, not 0", !/(^|[^\d.,])0\s*%/.test(home.text));
  //
  // A policy stated on several pages must say the same thing everywhere:
  //   for (const p of ["/pricing", "/about", "/faq", "/terms"]) await expectText(p, "30 days", `${p} states the notice period`, { mayBeHidden: true });
}
