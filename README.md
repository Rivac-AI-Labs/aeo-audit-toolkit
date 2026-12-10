# AEO Audit Toolkit

Four dependency-free Node scripts for measuring whether AI answer engines and search crawlers can actually read your website.

Most AI crawlers do not run JavaScript. A site that looks finished in a browser can be close to empty to the thing deciding whether to cite you. These scripts fetch what your server actually sends and measure it, the way a crawler does.

Built and maintained by [Rivac AI Labs](https://rivaclabs.com), an AI-powered GTM systems company for B2B teams, based in Mumbai, India.

## Why this exists

Every one of these checks comes from a real defect found on a production site, traced to a specific line of source, and fixed. A few examples of what they caught:

- **47.4% of a site's text sat inside `hidden` attributes.** It was all in the HTML, so a naive crawl reported it as readable. Any parser that honours `hidden` threw it away.
- **An entrance animation left every page blank without JavaScript.** An inline `opacity:0` wrapper near the top of `<body>` reduced one homepage from 7,734 characters to 150.
- **9 of 10 FAQ answers in the structured data were not on the page.** The component rendered a paraphrase instead of the marked-up answer, which is a manual-action risk.
- **A sitemap said every URL changed on the same day, every deploy.** A `lastmod` that always moves carries no information.
- **Titles measured 60 characters in the source and 66 in the browser**, because nobody decoded the HTML entities before counting.

## Install

No dependencies. Node 18 or newer (uses built-in `fetch`). Copy the one script you need into your project, or clone the repo.

```bash
git clone https://github.com/Rivac-AI-Labs/aeo-audit-toolkit.git
cd aeo-audit-toolkit
node crawl-audit.js https://example.com
```

## The scripts

### `crawl-audit.js`

The main one. Crawls your site the way a text-only bot does and reports what it can and cannot read.

```bash
node crawl-audit.js https://example.com
node crawl-audit.js https://example.com --out baseline.json      # save a baseline
node crawl-audit.js https://example.com --baseline baseline.json # compare later
```

It measures, across every URL in your sitemap:

- **Crawler access.** Fetches as GPTBot, ClaudeBot, PerplexityBot, Googlebot and a browser, and compares status and byte length. A 403 to one of them is the whole engagement.
- **What survives three readings.** Tags stripped, then `hidden` subtrees dropped with nesting honoured, then inline `opacity:0` removed. The gap between the first and second number is the content a DOM-aware parser throws away.
- **Metadata**, measured **after decoding HTML entities**, because `&amp;` is five characters for one. Titles over budget, descriptions over budget, duplicates, descriptions cut mid-bracket, canonical faults.
- **Structured data.** Which `@type`s appear on how many pages, invalid blocks, whether the entity graph uses `@id`, and whether every `FAQPage` answer appears verbatim in the visible page text.
- **The link graph.** Follows real `<a href>` in raw HTML, no JavaScript. Reports orphans, pages missing from the sitemap, click depth, and inbound links per page.
- **Payload.** Bytes per page and what share of them sit inside `<script>`.
- **Regression.** With `--baseline`, reports URLs lost, statuses changed, and pages that lost more than 10% of their text.

Exits non-zero when a comparison finds a regression, so it works in CI.

### `entity-check.js`

For when your site is technically clean and an assistant asked "what is <brand>?" still describes a different company.

```bash
node entity-check.js https://example.com --config my-company.json
```

Edit the `CONFIG` block at the top, or pass `--config`. It checks that your `Organization` markup carries one canonical name, registers every other spelling as `alternateName`, and asserts at least two facts that separate you from a namesake, **and that each of those facts also appears in visible copy**, because markup that says something the page never says is a fabrication even when it is true.

It deliberately cannot run the check that closes the problem, which is asking an assistant and reading the answer. It prints that question for you to ask by hand, and the reminder not to upgrade a visibility score because a commit shipped.

### `verify-template.js`

A per-project verification suite you copy and extend. It asserts things about your served HTML and exits non-zero when one breaks, so a fix cannot silently regress six weeks later. Includes an `expectText` helper that checks a string is present **and** outside every `hidden` subtree, which is the check that catches a collapsed accordion.

### `domain-diag.js`

DNS and HTTP diagnosis, for when someone says the site is down. Run it before assuming a deploy is broken.

## Reading the output

Every script ends with a line saying the output is a starting point rather than a verdict. That is meant literally. These tools measure; they do not decide. A few numbers that look alarming are usually correct behaviour:

- **A redirecting URL reported as "not indexed"** is the desired outcome. The destination gets indexed instead.
- **Zero `hidden="until-found"` in server HTML** means nothing on its own under React, which serialises `hidden` as a boolean and upgrades it after hydration.
- **A crawl of a local build** reports a canonical fault on every page, because canonicals correctly name the production domain.

And one that is never fine: **when a check returns zero, run a positive control.** Plant the thing the check looks for and confirm the count moves. A zero from a broken regex and a zero from a clean site look identical.

## What these tools will not do

They do not measure whether anyone can find you. A clean crawl says your site can be read, not that it has any authority, citations or third-party corroboration. Those are different questions with different evidence, and reporting one as the other is how a technical scorecard starts implying commercial results.

## Licence

MIT. Use them on client work, fork them, sell audits with them.

## Who maintains this

[Rivac AI Labs](https://rivaclabs.com) (also written Rivac Labs) is an AI-powered GTM systems company for B2B teams, founded in 2026 and based in Mumbai, India. We build go-to-market systems that connect prospecting, outreach, CRM and pipeline reporting, and we help companies get found in AI answers (AEO/GEO).

These scripts came out of real client engagements. If you run one against your site and the output does not make sense, open an issue with the output and the URL.
