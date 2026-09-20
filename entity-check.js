#!/usr/bin/env node
/**
 * entity-check.js: the mechanical half of `03-BUG-CATALOG.md` bug 32,
 * "the entity is linked but not distinguishable from a similarly named one".
 *
 * WHAT THIS CHECKS, AND WHAT IT CANNOT
 * The bug's real symptom is an assistant answering "what is <brand>?" with a
 * description of somebody else. No script can check that: it is one engine's
 * answer at one moment, it needs a human to read it, and it moves on a recrawl
 * schedule nobody controls. So this script checks the evidence the site is
 * supposed to be giving that engine, which is the part you can fix and the part
 * that has to be right before re-asking is worth anything:
 *
 *   1. one canonical name, identical on every page
 *   2. every other spelling the company is known by, registered as alternateName
 *   3. at least two facts that separate it from a namesake (founding date, address)
 *   4. each of those facts also present in copy a visitor can read
 *   5. both spellings stated in visible copy, once, not stuffed
 *   6. the retired spelling gone from everywhere except that one sentence
 *   7. the profiles in sameAs resolving
 *
 * The script prints the question to ask an assistant by hand at the end, with
 * the date to ask it, because that is the check that closes the bug and this is
 * not it. Passing every check here and still getting the wrong answer from an
 * engine is an expected state, not a contradiction: see bug 32's notes.
 *
 * Read-only. GETs only. Node 18+, no dependencies.
 *
 * Usage:
 *   node entity-check.js https://example.com                 (uses CONFIG below)
 *   node entity-check.js https://example.com --config c.json (same keys as CONFIG)
 *   node entity-check.js https://example.com --sample 80     (pages to crawl, default 40)
 */

// ---------------------------------------------------------------------------
// EDIT THIS PER CLIENT, or pass --config with the same keys.
// ---------------------------------------------------------------------------
const CONFIG = {
  // The one string the company wants to be known by.
  canonicalName: "Example Company",
  // Every other spelling it is known by. These must be registered as
  // alternateName, and they are NOT counted as the old brand surviving.
  alternateNames: ["Example Co"],
  // Facts that separate this company from a namesake. Each must be asserted in
  // markup AND findable in visible copy. Set a value to null to skip it.
  foundingDate: "2020",
  addressLocality: "London",
  addressCountry: "GB",
  // Strings that must no longer appear anywhere except the one sentence that
  // registers an alternate spelling. Leave empty if nothing was renamed.
  retiredStrings: [],
  // Pages that must carry the facts in visible copy. The about page is the
  // usual home for them.
  copyPages: ["/about"],
  // How many pages carrying an alternate spelling in copy is too many. One
  // sentence is evidence; the same sentence everywhere is keyword stuffing.
  maxPagesStatingAlternate: 3,
};

const args = process.argv.slice(2);
const ORIGIN = (args.find((a) => !a.startsWith("--")) || "https://example.com").replace(/\/$/, "");
const flag = (name, dflt) => {
  const i = args.indexOf("--" + name);
  return i === -1 ? dflt : args[i + 1];
};
const SAMPLE = Number(flag("sample", 40));
const cfgPath = flag("config", null);
const CFG = cfgPath ? { ...CONFIG, ...JSON.parse(require("fs").readFileSync(cfgPath, "utf8")) } : CONFIG;

const UA = { "User-Agent": "GPTBot/1.0 (+https://openai.com/gptbot)" };
const fails = [];
const warns = [];
const ok = (c, label) => {
  console.log(`  ${c ? "PASS" : "FAIL"}  ${label}`);
  if (!c) fails.push(label);
};
const warn = (label) => {
  console.log(`  NOTE  ${label}`);
  warns.push(label);
};

const get = async (p) => {
  try {
    const r = await fetch(p.startsWith("http") ? p : ORIGIN + p, { headers: UA, redirect: "follow" });
    return { status: r.status, html: await r.text() };
  } catch (e) {
    return { status: 0, html: "", error: String(e) };
  }
};

const decode = (s) =>
  s
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

/** Remove every subtree carrying a hidden attribute, nesting honoured, so
 *  "visible copy" means what a DOM-aware parser would actually read. */
function dropHidden(html) {
  const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const isHidden = (a) => /(^|\s)hidden(=""|='')?(?=[\s/>]|$)/.test(a) || /(^|\s)hidden="until-found"/.test(a);
  let out = "", last = 0, tag = null, depth = 0, m;
  while ((m = TAG.exec(html))) {
    const [full, slash, name, attrs, self] = m;
    const n = name.toLowerCase();
    const isVoid = VOID.has(n) || self === "/";
    if (!tag) {
      if (!slash && !isVoid && isHidden(attrs)) { out += html.slice(last, m.index); tag = n; depth = 1; }
    } else if (n === tag && !isVoid) {
      if (slash) { if (--depth === 0) { tag = null; last = m.index + full.length; } } else depth++;
    }
  }
  return tag ? out : out + html.slice(last);
}

const strip = (h) => h.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<style[\s\S]*?<\/style>/g, " ");
const visibleText = (h) => decode(strip(dropHidden(h)).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

const jsonld = (h) =>
  [...h.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => {
    try { return JSON.parse(m[1]); } catch { return null; }
  }).filter(Boolean);

/** Find an Organization node anywhere in a JSON-LD document, including @graph. */
function findOrg(doc) {
  const seen = [];
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    const t = n["@type"];
    const types = Array.isArray(t) ? t : [t];
    if (types.some((x) => typeof x === "string" && /Organization|Corporation|LocalBusiness|NGO/.test(x))) seen.push(n);
    Object.values(n).forEach(walk);
  };
  walk(doc);
  return seen[0] || null;
}

(async () => {
  console.log(`Entity check against ${ORIGIN}`);
  console.log(`  canonical name: "${CFG.canonicalName}"`);
  console.log(`  alternates:     ${CFG.alternateNames.map((s) => `"${s}"`).join(", ") || "(none)"}\n`);

  // ---- collect pages: the sitemap if there is one, plus the copy pages -----
  const sm = await get("/sitemap.xml");
  let paths = [...sm.html.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => {
    try { return new URL(m[1]).pathname; } catch { return null; }
  }).filter(Boolean);
  if (!paths.length) paths = ["/"];
  // Sample evenly across the sitemap rather than taking the first N, which on
  // most sites are all one template.
  const step = Math.max(1, Math.floor(paths.length / SAMPLE));
  const sampled = paths.filter((_, i) => i % step === 0).slice(0, SAMPLE);
  for (const p of ["/", ...CFG.copyPages]) if (!sampled.includes(p)) sampled.unshift(p);
  console.log(`Sitemap lists ${paths.length} URLs; checking ${sampled.length}.\n`);

  const pages = {};
  for (const p of sampled) pages[p] = await get(p);
  const fetched = Object.entries(pages).filter(([, r]) => r.status === 200);
  if (!fetched.length) {
    console.log("  FAIL  nothing returned 200; check the origin");
    process.exit(1);
  }

  // ---- 1 to 3. the markup -------------------------------------------------
  console.log("=== markup: one name, every spelling, and the facts that separate it ===");
  let withOrg = 0, rightName = 0, withAlt = 0, withFounded = 0, withAddress = 0;
  const wrongNames = new Set();
  for (const [, r] of fetched) {
    const org = jsonld(r.html).map(findOrg).find(Boolean);
    if (!org) continue;
    withOrg++;
    if (org.name === CFG.canonicalName) rightName++;
    else if (org.name) wrongNames.add(String(org.name));
    const alts = [].concat(org.alternateName || []);
    if (CFG.alternateNames.every((a) => alts.includes(a))) withAlt++;
    if (org.foundingDate) withFounded++;
    const addr = org.address || {};
    if (addr.addressLocality || addr.addressCountry) withAddress++;
  }
  const n = fetched.length;
  ok(withOrg === n, `an Organization node on ${withOrg} of ${n} pages checked`);
  ok(rightName === withOrg && withOrg > 0, `name is exactly the canonical string on ${rightName} of ${withOrg}${wrongNames.size ? ` (also saw: ${[...wrongNames].join(", ")})` : ""}`);
  if (CFG.alternateNames.length) {
    ok(withAlt === withOrg, `every alternate spelling registered in alternateName on ${withAlt} of ${withOrg}`);
  }
  const facts = [];
  if (CFG.foundingDate) { ok(withFounded === withOrg, `foundingDate asserted on ${withFounded} of ${withOrg}`); facts.push(["founding date", CFG.foundingDate]); }
  if (CFG.addressLocality || CFG.addressCountry) { ok(withAddress === withOrg, `an address asserted on ${withAddress} of ${withOrg}`); facts.push(["locality", CFG.addressLocality]); }
  const distinguishing = [CFG.foundingDate, CFG.addressLocality].filter(Boolean).length;
  ok(distinguishing >= 2, `at least two distinguishing facts configured (have ${distinguishing}); a name and an @id alone cannot separate two companies`);

  // ---- 4 and 5. the copy that has to back the markup ----------------------
  console.log("\n=== visible copy: every asserted fact readable by a person ===");
  const copyText = {};
  for (const [p, r] of fetched) copyText[p] = visibleText(r.html);
  const anywhere = Object.values(copyText).join(" \u0001 ");
  for (const [label, value] of facts) {
    if (!value) continue;
    const found = Object.keys(copyText).filter((p) => copyText[p].includes(value));
    ok(found.length > 0, `the ${label} ("${value}") appears in visible copy${found.length ? ` on ${found.slice(0, 3).join(", ")}${found.length > 3 ? ` and ${found.length - 3} more` : ""}` : " NOWHERE, so the markup states a fact the site never does"}`);
  }
  ok(anywhere.includes(CFG.canonicalName), `the canonical name appears in visible copy`);
  for (const alt of CFG.alternateNames) {
    const on = Object.keys(copyText).filter((p) => copyText[p].includes(alt));
    ok(on.length > 0, `the alternate spelling "${alt}" is stated in visible copy at least once${on.length ? ` (${on.slice(0, 3).join(", ")})` : ""}`);
    if (on.length > CFG.maxPagesStatingAlternate)
      warn(`"${alt}" appears in the copy of ${on.length} pages. One sentence is evidence; the same sentence everywhere reads as keyword stuffing.`);
  }

  // ---- 6. the retired spelling -------------------------------------------
  if (CFG.retiredStrings.length) {
    console.log("\n=== the retired string is gone ===");
    for (const dead of CFG.retiredStrings) {
      const on = Object.keys(copyText).filter((p) => copyText[p].includes(dead));
      ok(on.length === 0, `"${dead}" appears in the visible copy of ${on.length} pages${on.length ? `: ${on.slice(0, 5).join(", ")}` : ""}`);
      const inHtml = fetched.filter(([, r]) => r.html.includes(dead)).length;
      if (inHtml > on.length)
        warn(`"${dead}" is still in the full HTML of ${inHtml} pages while visible on ${on.length}. Check the JSON-LD, meta descriptions and og tags: a retired label survives longest where nobody reads it (03 bug 26).`);
    }
  }

  // ---- 7. the profiles ----------------------------------------------------
  console.log("\n=== the profiles the site points at ===");
  const home = pages["/"] || fetched[0][1];
  const org = jsonld(home.html).map(findOrg).find(Boolean);
  const sameAs = [].concat((org && org.sameAs) || []);
  if (!sameAs.length) {
    warn("no sameAs on the Organization. Linking the company's own profiles is the cheapest corroboration there is.");
  } else {
    // A social network refusing a bot is not a broken profile. Treat the
    // refusal statuses as "cannot tell from here" and say so, or every run
    // reports a working X, LinkedIn or Instagram profile as a dead link.
    const BLOCKED = new Set([401, 402, 403, 405, 429, 999]);
    let bad = 0, blocked = 0;
    for (const u of sameAs) {
      const r = await get(u);
      const state = r.status >= 200 && r.status < 400 ? "ok" : BLOCKED.has(r.status) ? "blocked" : "broken";
      if (state === "broken") bad++;
      if (state === "blocked") blocked++;
      console.log(`    ${String(r.status || "ERR").padEnd(3)} ${state === "blocked" ? "(blocks bots, check by hand)" : state === "ok" ? "" : "BROKEN"}  ${u}`);
    }
    ok(bad === 0, `${sameAs.length} sameAs profiles, ${bad} genuinely broken${blocked ? `, ${blocked} blocking this script` : ""}`);
    warn("A profile that resolves is not a profile that agrees, and this script cannot read most of them. Open each one and check three things by hand: that it shows the canonical name, that it is not an empty shell, and that it links back to the site. An abandoned profile with no display name corroborates nothing and is worth removing from sameAs rather than leaving as evidence.");
  }

  // ---- the check this script is not --------------------------------------
  console.log("\n=== the check that actually closes bug 32, which this script cannot run ===");
  console.log(`  Ask an assistant, in a fresh session, with no other context:`);
  console.log(`      "what is ${CFG.canonicalName}?"   and   "who runs ${CFG.canonicalName}?"`);
  console.log(`  Record the answer verbatim, including which organisation it described.`);
  console.log(`  Expect it to keep being wrong for a while after everything above passes:`);
  console.log(`  it depends on a recrawl, and on the profiles carrying the canonical name.`);
  console.log(`  Write down the date you will ask again, and do not upgrade the external`);
  console.log(`  visibility score before then (05 item 33).`);

  console.log(`\n=== ${fails.length ? fails.length + " FAILURES" : "ALL PASS"}${warns.length ? ", " + warns.length + " notes" : ""} ===`);
  fails.forEach((f) => console.log("  FAIL " + f));
  warns.forEach((w) => console.log("  NOTE " + w));
  console.log("\nOutput is a starting point, not a verdict: confirm each finding before it goes in a report.\n");
  process.exit(fails.length ? 1 : 0);
})();
