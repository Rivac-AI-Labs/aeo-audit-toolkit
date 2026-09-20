/**
 * Domain reachability diagnosis. Run this BEFORE changing any DNS, TLS or
 * redirect configuration when someone reports a site as unreachable.
 *
 *   node domain-diag.js example.com
 *
 * The usual outcome is that nothing is broken and the reporting tool's own
 * environment could not resolve the host. Editing working production DNS on
 * the strength of that is the fastest way to actually take a site down.
 *
 * Read the error class first, it tells you the layer:
 *   "Could not resolve host" -> DNS, usually the CLIENT's resolver
 *   timeout / refused        -> network or origin
 *   certificate error        -> TLS
 *   403                      -> bot management / WAF
 *   5xx                      -> the application
 *
 * No dependencies, Node 18+.
 */

const HOST = (process.argv[2] || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
if (!HOST) {
  console.error("usage: node domain-diag.js example.com");
  process.exit(1);
}
const APEX = HOST.replace(/^www\./, "");
const WWW = `www.${APEX}`;

const DOH = [
  ["Cloudflare 1.1.1.1", "https://cloudflare-dns.com/dns-query"],
  ["Google 8.8.8.8", "https://dns.google/resolve"],
];

async function doh(endpoint, name, type) {
  try {
    const res = await fetch(`${endpoint}?name=${encodeURIComponent(name)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const j = await res.json();
    return {
      status: j.Status,
      answers: (j.Answer || []).map((a) => a.data),
    };
  } catch (e) {
    return { error: String(e).slice(0, 60) };
  }
}

async function head(url) {
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "GPTBot/1.0 (+https://openai.com/gptbot)" },
    });
    const body = await res.text().catch(() => "");
    return { status: res.status, location: res.headers.get("location"), bytes: body.length, server: res.headers.get("server") };
  } catch (e) {
    return { error: String(e).slice(0, 70) };
  }
}

const CRAWLER_UAS = [
  ["GPTBot", "GPTBot/1.0 (+https://openai.com/gptbot)"],
  ["ClaudeBot", "ClaudeBot/1.0"],
  ["PerplexityBot", "PerplexityBot/1.0"],
  ["Googlebot", "Mozilla/5.0 (compatible; Googlebot/2.1)"],
  ["Browser", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120"],
];

(async () => {
  console.log(`\n=== domain diagnosis: ${APEX} ===\n`);

  // 1. DNS from independent public resolvers
  console.log("1. DNS (independent public resolvers, bypasses your local cache)");
  let resolvedAnywhere = false;
  for (const [label, ep] of DOH) {
    for (const name of [APEX, WWW]) {
      for (const type of ["A", "AAAA", "NS"]) {
        const r = await doh(ep, name, type);
        if (r.error) {
          console.log(`   ${label.padEnd(20)} ${name.padEnd(24)} ${type.padEnd(5)} ERROR ${r.error}`);
          continue;
        }
        const st = r.status === 0 ? "NOERROR" : r.status === 3 ? "NXDOMAIN" : `STATUS_${r.status}`;
        if (type === "A" && r.answers.length) resolvedAnywhere = true;
        console.log(
          `   ${label.padEnd(20)} ${name.padEnd(24)} ${type.padEnd(5)} ${st.padEnd(9)} ${
            r.answers.join(", ").slice(0, 70) || "(none)"
          }`
        );
      }
    }
  }
  if (!resolvedAnywhere) {
    console.log("\n   !! No A record from any public resolver. This IS a real DNS problem.");
    console.log("      Check: registrar nameservers, zone records, domain expiry/hold.\n");
  }

  // 2. IPv6 note
  const aaaa = await doh(DOH[0][1], APEX, "AAAA");
  if (!aaaa.error && (!aaaa.answers || aaaa.answers.length === 0)) {
    console.log("\n   note: no AAAA record. Normal for several major hosts (Vercel apex");
    console.log("         publishes none), but an IPv6-only client with no NAT64 would");
    console.log("         report exactly 'could not resolve host'. Check the reporter's network.");
  }

  // 3. HTTP across scheme and host
  console.log("\n2. HTTP (status, redirect chain)");
  for (const url of [`https://${APEX}/`, `https://${WWW}/`, `http://${APEX}/`, `http://${WWW}/`]) {
    const r = await head(url);
    console.log(
      r.error
        ? `   ${url.padEnd(34)} ERROR ${r.error}`
        : `   ${url.padEnd(34)} ${String(r.status).padEnd(4)} ${r.location ? "-> " + r.location : `${r.bytes}b`}  ${r.server || ""}`
    );
  }

  // 4. Control files
  console.log("\n3. CONTROL FILES");
  for (const p of ["/robots.txt", "/sitemap.xml", "/llms.txt"]) {
    const r = await head(`https://${APEX}${p}`);
    console.log(r.error ? `   ${p.padEnd(16)} ERROR ${r.error}` : `   ${p.padEnd(16)} ${r.status}  ${r.bytes}b`);
  }

  // 5. Per user-agent, rules out bot management
  console.log("\n4. PER USER-AGENT (identical bytes = no bot-based blocking)");
  for (const [label, ua] of CRAWLER_UAS) {
    try {
      const res = await fetch(`https://${APEX}/`, { headers: { "User-Agent": ua } });
      const b = (await res.text()).length;
      console.log(`   ${label.padEnd(16)} ${res.status}  ${b}b`);
    } catch (e) {
      console.log(`   ${label.padEnd(16)} ERROR ${String(e).slice(0, 50)}`);
    }
  }

  // 6. Intermittency
  console.log("\n5. INTERMITTENCY (10 consecutive fetches)");
  let fails = 0;
  const codes = [];
  for (let i = 0; i < 10; i++) {
    const r = await head(`https://${APEX}/robots.txt`);
    codes.push(r.error ? "ERR" : r.status);
    if (r.error || r.status >= 400) fails++;
    await new Promise((r) => setTimeout(r, 400));
  }
  console.log(`   ${codes.join(" ")}   failures: ${fails}/10`);

  console.log("\n--- What you may claim ---");
  console.log("Only what you measured. 'Resolves from N public resolvers and serves 200");
  console.log("from this network' is defensible. 'The site is up' (or down) globally is not.");
  console.log("Confirm from a genuinely different network before concluding.\n");
})();
