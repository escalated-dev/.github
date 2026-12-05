#!/usr/bin/env node
/**
 * Lifetime download counts for every official Escalated package.
 *
 * Reads the package list from sources.json, asks each registry for its lifetime
 * count, and writes downloads.json. A source that fails or is rate limited keeps
 * the last good count from the previous downloads.json, marked stale with the
 * time it was fetched. The total is the sum of the stored rows and is null until
 * every source has a valid count, so a consumer can trust it as-is.
 *
 * Usage:
 *   node refresh.mjs --sources sources.json --previous previous.json --out downloads.json
 *
 * GITHUB_TOKEN, when set, authenticates the GitHub releases API.
 * No dependencies: Node 22 or later.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = 1;

export const REGISTRIES = {
    packagist: 'Packagist',
    npm: 'npm',
    pypi: 'PyPI',
    rubygems: 'RubyGems',
    'github-releases': 'GitHub Releases',
};

/** npm caps the length of a ranged query; 365 days stays under it. */
export const NPM_WINDOW_DAYS = 365;

const USER_AGENT = 'escalated-dev download stats (+https://github.com/escalated-dev/.github)';
const GITHUB_MAX_PAGES = 50;

export class CounterFailed extends Error {}

/**
 * A small JSON client: retries dropped connections, reports rate limits and
 * error statuses as CounterFailed so the caller keeps the last good count.
 */
export function createClient({ fetchImpl = globalThis.fetch, githubToken = null, retryDelayMs = 1000, timeoutMs = 30000 } = {}) {
    async function get(url, { github = false } = {}) {
        const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };

        if (github) {
            headers.Accept = 'application/vnd.github+json';
            headers['X-GitHub-Api-Version'] = '2022-11-28';
            if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
        }

        let response;
        for (let attempt = 1; ; attempt++) {
            try {
                response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
                break;
            } catch (error) {
                if (attempt >= 3) {
                    throw new CounterFailed(`Could not reach ${new URL(url).host}: ${error.message}`);
                }
                await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
            }
        }

        const host = new URL(url).host;
        if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
            throw new CounterFailed(`Rate limited by ${host} (HTTP ${response.status})`);
        }
        if (!response.ok) {
            throw new CounterFailed(`HTTP ${response.status} from ${url}`);
        }

        let json;
        try {
            json = await response.json();
        } catch {
            throw new CounterFailed(`Response from ${url} is not JSON`);
        }
        if (json === null || typeof json !== 'object') {
            throw new CounterFailed(`Response from ${url} is not a JSON object`);
        }

        return { json, headers: response.headers };
    }

    return { get };
}

export function requireCount(value, field, url) {
    if (Number.isSafeInteger(value) && value >= 0) return value;
    // ClickHouse quotes 64-bit integers in JSON output.
    if (typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
    throw new CounterFailed(`${field} from ${url} is not a non-negative integer`);
}

/* ---------------------------------------------------------------- counters */

/** @see https://packagist.org/apidoc#get-package-download-stats */
async function packagist(client, pkg) {
    const url = `https://packagist.org/packages/${pkg}/stats.json`;
    const { json } = await client.get(url);
    return { downloads: requireCount(json.downloads?.total, 'downloads.total', url), url };
}

/** @see https://guides.rubygems.org/rubygems-org-api/ */
async function rubygems(client, pkg) {
    const url = `https://rubygems.org/api/v1/gems/${pkg}.json`;
    const { json } = await client.get(url);
    return { downloads: requireCount(json.downloads, 'downloads', url), url };
}

/**
 * PyPI has no download totals of its own. ClickHouse hosts a public copy of the
 * PyPI BigQuery download logs rolled up per project per day, queryable over HTTP
 * by the read-only "play" user. The query URL is the row's source link.
 *
 * ClickHouse's today() takes no timezone argument, so complete UTC days are
 * selected with toDate(now('UTC')).
 *
 * @see https://packaging.python.org/en/latest/guides/analyzing-pypi-package-downloads/
 */
export function pypiQueryUrl(pkg) {
    if (!/^[A-Za-z0-9._-]+$/.test(pkg)) {
        throw new CounterFailed(`Invalid PyPI project name: ${pkg}`);
    }
    const sql = 'SELECT sum(count) AS downloads, max(date) AS through_date '
        + 'FROM pypi.pypi_downloads_per_day '
        + `WHERE project = '${pkg}' AND date < toDate(now('UTC')) `
        + 'FORMAT JSON';
    return `https://sql-clickhouse.clickhouse.com/?user=play&query=${encodeURIComponent(sql)}`;
}

async function pypi(client, pkg) {
    const url = pypiQueryUrl(pkg);
    const { json } = await client.get(url);
    if (json.exception) {
        throw new CounterFailed(`ClickHouse rejected the query: ${String(json.exception).slice(0, 160)}`);
    }
    const row = json.data?.[0];
    if (!row || typeof row !== 'object') throw new CounterFailed(`No result row from ${url}`);
    return {
        downloads: requireCount(row.downloads, 'downloads', url),
        url,
        through: typeof row.through_date === 'string' ? row.through_date : null,
    };
}

/**
 * Sums download_count over the .zip files uploaded to published releases, once
 * per asset ID. GitHub's automatic source archives and git clones have no public
 * counter, so they are not included.
 *
 * @see https://docs.github.com/en/rest/releases/releases#list-releases
 */
async function githubReleases(client, repo) {
    const firstPage = `https://api.github.com/repos/${repo}/releases?per_page=100`;
    const zipDownloads = new Map();
    let releases = 0;
    let url = firstPage;

    for (let page = 1; url; page++) {
        if (page > GITHUB_MAX_PAGES) throw new CounterFailed(`More than ${GITHUB_MAX_PAGES} pages of releases for ${repo}`);

        const { json, headers } = await client.get(url, { github: true });
        if (!Array.isArray(json)) throw new CounterFailed(`Releases response from ${url} is not a list`);

        for (const release of json) {
            if (!release || release.draft === true) continue;
            releases++;
            for (const asset of release.assets ?? []) {
                if (!Number.isSafeInteger(asset?.id)) continue;
                if (!String(asset.name ?? '').toLowerCase().endsWith('.zip')) continue;
                zipDownloads.set(asset.id, requireCount(asset.download_count, 'download_count', url));
            }
        }

        const next = /<([^>]+)>;\s*rel="next"/.exec(headers.get('link') ?? '')?.[1];
        url = next && next.startsWith('https://api.github.com/') ? next : null;
    }

    let downloads = 0;
    for (const count of zipDownloads.values()) downloads += count;

    return { downloads, url: firstPage, releases, zipAssets: zipDownloads.size };
}

const day = (iso) => new Date(`${iso}T00:00:00Z`);
const iso = (date) => date.toISOString().slice(0, 10);
const addDays = (date, days) => new Date(date.getTime() + days * 86400000);

/**
 * Split [first, last] into consecutive, non-overlapping inclusive windows of at
 * most NPM_WINDOW_DAYS days. Dates are YYYY-MM-DD strings in UTC.
 */
export function npmWindows(first, last) {
    const windows = [];
    const end = day(last);
    for (let start = day(first); start <= end; ) {
        let windowEnd = addDays(start, NPM_WINDOW_DAYS - 1);
        if (windowEnd > end) windowEnd = end;
        windows.push([iso(start), iso(windowEnd)]);
        start = addDays(windowEnd, 1);
    }
    return windows;
}

/**
 * npm only answers ranged queries, so a lifetime total is the sum of windows from
 * first publication through npm's latest reported day. A window that ends before
 * that day cannot change, so its count is reused from the previous run.
 *
 * @see https://github.com/npm/registry/blob/main/docs/download-counts.md
 */
async function npm(client, pkg, previous) {
    const registryUrl = `https://registry.npmjs.org/${pkg}`;
    const created = (await client.get(registryUrl)).json.time?.created;
    if (typeof created !== 'string' || Number.isNaN(Date.parse(created))) {
        throw new CounterFailed(`No first publication date in ${registryUrl}`);
    }
    const firstPublished = new Date(created).toISOString().slice(0, 10);

    const lastDayUrl = `https://api.npmjs.org/downloads/point/last-day/${pkg}`;
    const latest = (await client.get(lastDayUrl)).json.end;
    if (typeof latest !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(latest)) {
        throw new CounterFailed(`No reported end date in ${lastDayUrl}`);
    }

    const cached = new Map();
    for (const query of previous?.queries ?? []) {
        if (query?.complete === true && Number.isSafeInteger(query.downloads)) {
            cached.set(`${query.start}:${query.end}`, query);
        }
    }

    const queries = [];
    for (const [start, end] of npmWindows(firstPublished, latest)) {
        const range = `${start}:${end}`;
        const complete = end < latest;

        if (complete && cached.has(range)) {
            queries.push(cached.get(range));
            continue;
        }

        const url = `https://api.npmjs.org/downloads/point/${range}/${pkg}`;
        const { json } = await client.get(url);
        if (json.start !== start || json.end !== end) {
            throw new CounterFailed(`npm answered ${url} for a different range`);
        }
        queries.push({ start, end, downloads: requireCount(json.downloads, 'downloads', url), url, complete });
    }

    return {
        downloads: queries.reduce((sum, query) => sum + query.downloads, 0),
        url: `https://www.npmjs.com/package/${pkg}`,
        through: latest,
        queries,
    };
}

export const COUNTERS = { packagist, npm, pypi, rubygems, 'github-releases': githubReleases };

/* ----------------------------------------------------------------- refresh */

/** @returns {{key: string, type: string, package: string}[]} */
export function listSources(config) {
    const sources = [];
    for (const [type, packages] of Object.entries(config)) {
        if (!COUNTERS[type]) throw new Error(`Unknown source type "${type}" in sources.json`);
        if (!Array.isArray(packages)) throw new Error(`"${type}" in sources.json must be a list`);
        for (const pkg of packages) sources.push({ key: `${type}:${pkg}`, type, package: pkg });
    }
    if (sources.length === 0) throw new Error('sources.json lists no packages');
    if (new Set(sources.map((source) => source.key)).size !== sources.length) throw new Error('sources.json lists a package twice');
    return sources;
}

/**
 * Refresh every source and build the next downloads.json document.
 *
 * @param {object} options
 * @param {object} options.config     parsed sources.json
 * @param {object|null} options.previous  the last downloads.json, or null
 * @param {{get: Function}} options.client
 * @param {Date} [options.now]
 */
export async function refresh({ config, previous = null, client, now = new Date() }) {
    const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const previousRows = new Map((previous?.sources ?? []).map((row) => [row.key, row]));
    const rows = [];
    const failures = [];

    for (const source of listSources(config)) {
        const last = previousRows.get(source.key);
        const base = { key: source.key, registry: REGISTRIES[source.type], package: source.package };

        try {
            const result = await COUNTERS[source.type](client, source.package, last);

            // A lifetime total does not fall to zero. Treat that as an upstream
            // fault instead of overwriting the last good count.
            if (result.downloads === 0 && last?.downloads > 0) {
                throw new CounterFailed(`Reported 0 downloads after a previous count of ${last.downloads}`);
            }

            rows.push({
                ...base,
                downloads: result.downloads,
                url: result.url,
                fetchedAt: at,
                attemptedAt: at,
                stale: false,
                lastError: null,
                through: result.through ?? null,
                zipAssets: result.zipAssets ?? null,
                queries: result.queries ?? [],
            });
        } catch (error) {
            const message = String(error?.message ?? error).slice(0, 250);
            failures.push({ key: source.key, error: message });
            rows.push({
                ...base,
                downloads: Number.isSafeInteger(last?.downloads) ? last.downloads : null,
                url: last?.url ?? null,
                fetchedAt: last?.fetchedAt ?? null,
                attemptedAt: at,
                stale: Number.isSafeInteger(last?.downloads),
                lastError: message,
                through: last?.through ?? null,
                zipAssets: last?.zipAssets ?? null,
                queries: last?.queries ?? [],
            });
        }
    }

    const complete = rows.every((row) => Number.isSafeInteger(row.downloads) && row.fetchedAt);
    const fetchedTimes = rows.map((row) => row.fetchedAt).filter(Boolean).sort();

    return {
        document: {
            schemaVersion: SCHEMA_VERSION,
            generatedAt: at,
            complete,
            // Recomputed from the rows every run, so a retry can never count a source twice.
            total: complete ? rows.reduce((sum, row) => sum + row.downloads, 0) : null,
            refreshedAt: fetchedTimes.at(-1) ?? null,
            sources: rows,
        },
        failures,
    };
}

/* --------------------------------------------------------------------- cli */

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i += 2) {
        if (!argv[i].startsWith('--')) throw new Error(`Unexpected argument ${argv[i]}`);
        args[argv[i].slice(2)] = argv[i + 1];
    }
    return args;
}

async function readJsonIfPresent(path) {
    if (!path) return null;
    try {
        return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const config = JSON.parse(await readFile(args.sources ?? new URL('sources.json', import.meta.url), 'utf8'));
    const previous = await readJsonIfPresent(args.previous);
    const client = createClient({ githubToken: process.env.GITHUB_TOKEN || null });

    const { document, failures } = await refresh({ config, previous, client });

    for (const row of document.sources) {
        const count = row.downloads === null ? '-' : row.downloads.toLocaleString('en-US');
        console.log(`${row.lastError ? 'FAILED' : 'ok    '}  ${row.key.padEnd(60)} ${count.padStart(10)}`);
    }
    for (const failure of failures) {
        // Surfaces as an annotation on the workflow run.
        console.log(`::warning title=${failure.key}::${failure.error} (kept the last good count)`);
    }
    console.log(document.complete
        ? `Total: ${document.total.toLocaleString('en-US')} downloads`
        : `Total not published: ${document.sources.filter((row) => row.downloads !== null).length} of ${document.sources.length} sources have a valid count`);

    if (args.out) await writeFile(args.out, `${JSON.stringify(document, null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    main().catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
