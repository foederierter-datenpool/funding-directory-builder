import { pool, emit, fetchOk } from "@directory-builder/core/fetch"

// DSEE Förderdatenbank is server-rendered HTML. The listing is paginated: the root
// is page 1, then /p2 … /pN. Each listing links to detail pages at
// /foerderprogramme/<slug>. We collect every detail URL across all listing pages,
// then fetch each detail page and write it as <slug>.html — the per-file lift step
// (src/lift/html.sparql) turns each into RDF; the extract picks out title +
// description. Two-phase: crawl the listing, then fetch details.
//
// Concurrency, retry and status checking come from @directory-builder/core/fetch.
// This source is why fetchOk exists: it previously checked no status anywhere, so a
// 500 or a bot-challenge page was written to disk and lifted as though it were a
// programme, and a 1349-page harvest had no way to tell a short corpus from a
// complete one. Nothing downstream can detect that — an error page yields no fields,
// which reads exactly like a programme that happens not to state any.
//
// stopOnError stays at its default (true). A partial harvest nobody notices is the
// worse failure while nothing validates volume; better to fail the run loudly. The
// count check below is the cheap half of that until harvest validation lands.

// Records per lifted file. See the note at the emit call below.
const CHUNK = 200

const OUT_DIR = process.argv[2]
const BASE_URL = (process.argv[3] ?? "https://foerderdatenbank.d-s-e-e.de").replace(/\/$/, "")
// argv[4] = run params JSON; { limit } caps records (0 / absent = no cap).

const { limit } = JSON.parse(process.argv[4] || "{}")
const LIMIT = Number(limit?.[0]) || Infinity
const detailRe = /href="([^"]*\/foerderprogramme\/[^"#?]+)"/g
const RETRY = { attempts: 5 }
const text = (url) => fetchOk(url).then((r) => r.text())

// Discover the last page number from the root listing's pagination links.
const rootHtml = await text(`${BASE_URL}/`)
const pageNums = [...rootHtml.matchAll(/\/p(\d+)\b/g)].map((m) => Number(m[1]))
const lastPage = pageNums.length ? Math.max(...pageNums) : 1

// Phase 1: every listing page, concurrently. Previously this loop stopped early once
// LIMIT slugs had been seen; it now fetches all of them and slices afterwards. The
// pages are cheap (54 of them) and pool returns results index-aligned, so slugs are
// collected in page order and a capped run takes a *reproducible* prefix rather than
// whichever pages happened to finish first.
const pageUrls = Array.from({ length: lastPage - 1 }, (_, i) => `${BASE_URL}/p${i + 2}`)
const { results: pages } = await pool(pageUrls, text,
    { concurrency: 3, delayMs: 100, retry: RETRY })

const slugs = new Map()   // slug -> absolute detail URL, insertion-ordered by page
const addLinks = (html) => {
    for (const m of html.matchAll(detailRe)) {
        const href = m[1].replace(/&amp;/g, "&")
        const url = href.startsWith("http") ? href : new URL(href, BASE_URL).toString()
        const slug = url.split("/foerderprogramme/")[1].replace(/\/$/, "")
        if (!slugs.has(slug)) slugs.set(slug, url)
    }
}
addLinks(rootHtml)
for (const html of pages) addLinks(html)
console.log(`  ${lastPage} listing pages → ${slugs.size} distinct detail URLs`)

// Phase 2: the detail pages. Deduplicated above, because a duplicate here costs an
// HTTP request now and a JVM at lift later, and nothing downstream can undo either.
const queue = [...slugs.entries()].slice(0, LIMIT === Infinity ? undefined : LIMIT)
// The listing sometimes still links to a programme whose detail page is already
// gone (404/410) -- seen with foerderung-der-sparkassenstiftung-korschenbroich.
// That is the source's own inconsistency, not a broken harvest, so such pages are
// skipped with a warning and dropped from the expected count. Any other status
// still fails the run, and so does a large share of gone pages, which points at
// a changed site rather than a few stale links.
const GONE = new Set([404, 410])
const MAX_GONE = Math.max(5, Math.ceil(queue.length * 0.01))
const gone = []
const fetchDetail = async ([slug, url]) => {
    try {
        return { name: slug, content: await text(url) }
    } catch (error) {
        const status = error.status ?? error.originalError?.status
        if (!GONE.has(status)) throw error
        gone.push(`${status} ${url}`)
        return null
    }
}
const { results: fetched } = await pool(queue, fetchDetail, {
    concurrency: 3,
    delayMs: 100,
    retry: RETRY,
    onProgress: ({ completed, total }) => process.stdout.write(`\r  ${completed}/${total}`),
})
process.stdout.write("\n")
for (const line of gone) console.warn(`  warning: listed detail page is gone, skipped: ${line}`)
if (gone.length > MAX_GONE)
    throw new Error(`${gone.length} of ${queue.length} listed detail pages are gone (limit ${MAX_GONE}) — the site layout may have changed`)
const results = fetched.filter(Boolean)

// CHUNK is why this writes through emit rather than a file per page. Lift spawns
// one JVM per raw file, so ~1330 pages was ~1330 JVM starts and roughly 45 minutes;
// at 200 per file it is 7 starts.
//
// Chunking only pays because core (>= 0.10.0) splits a lifted chunk back into one
// TTL per record, recognising emit's own wrapper. Without that split it costs more
// than it saves: extract gets one store per lifted *file*, and that isolation is
// what stops patterns cross-joining, so a chunked file forces every pattern to
// anchor to its record and walk down from it -- total extract then grows as n^1.2
// in the chunk size: roughly 65 hours against 7 minutes unchunked, at this scale.
//
// With the split, lift keeps its 7 JVMs and extract keeps one record per store, so
// extract.sparql needs no anchoring and no traversal, and chunk size is purely a
// lift concern.
//
// expect.total is the enumerated URL count, which turns the phase-1 listing crawl
// into the completeness check for phase 2: every detail page we found a link to
// must have produced a document, apart from the gone pages skipped above.
await emit(results, {
    outDir: OUT_DIR,
    format: "html",
    mode: "documents",
    chunk: CHUNK,
    stem: "programmes",
    expect: { total: queue.length - gone.length },
})
