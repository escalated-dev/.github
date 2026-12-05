import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createClient, listSources, npmWindows, pypiQueryUrl, refresh } from './refresh.mjs';

const config = JSON.parse(readFileSync(new URL('sources.json', import.meta.url), 'utf8'));

/*
 * Per-source counts from the live refresh on 2026-12-04. They sum to the 192,095
 * reference snapshot recorded that day. Fixtures only: the workflow always
 * publishes what the registries report.
 */
const REFERENCE = {
    'packagist:escalated-dev/escalated-laravel': 74609,
    'packagist:escalated-dev/escalated-filament': 7265,
    'packagist:escalated-dev/locale': 72119,
    'npm:@escalated-dev/escalated': 16522,
    'npm:@escalated-dev/locale': 10081,
    'npm:@escalated-dev/plugin-sdk': 348,
    'pypi:escalated-django': 10680,
    'rubygems:escalated': 349,
    'github-releases:escalated-dev/escalated-wordpress': 79,
    'github-releases:escalated-dev/escalated-plugin-community': 9,
    'github-releases:escalated-dev/escalated-plugin-slack': 9,
    'github-releases:escalated-dev/escalated-plugin-nps': 9,
    'github-releases:escalated-dev/escalated-plugin-jira': 8,
    'github-releases:escalated-dev/escalated-plugin-marketplace': 6,
    'github-releases:escalated-dev/escalated-plugin-web-widget': 2,
};
const REFERENCE_TOTAL = 192095;

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000) + 1;

/**
 * A fetch that answers like every registry. `failing` maps a source key to the
 * Response it gets instead. npm packages spread their total evenly by day.
 */
function fakeRegistries({ counts = REFERENCE, failing = {}, npmFirstPublished = '2026-02-08', npmThrough = '2026-12-03' } = {}) {
    const requested = [];
    const fetchImpl = async (url) => {
        requested.push(url);
        const { host, pathname, searchParams } = new URL(url);
        const path = decodeURIComponent(pathname);
        const respond = (key, ok) => (failing[key] ? failing[key].clone() : ok());
        let m;

        if (host === 'packagist.org' && (m = /^\/packages\/(.+)\/stats\.json$/.exec(path))) {
            return respond(`packagist:${m[1]}`, () => json({ downloads: { total: counts[`packagist:${m[1]}`], monthly: 1, daily: 1 } }));
        }
        if (host === 'rubygems.org' && (m = /^\/api\/v1\/gems\/(.+)\.json$/.exec(path))) {
            return respond(`rubygems:${m[1]}`, () => json({ name: m[1], downloads: counts[`rubygems:${m[1]}`] }));
        }
        if (host === 'sql-clickhouse.clickhouse.com') {
            const project = /project = '([^']+)'/.exec(searchParams.get('query'))[1];
            return respond(`pypi:${project}`, () => json({ rows: 1, data: [{ downloads: String(counts[`pypi:${project}`]), through_date: '2026-12-04' }] }));
        }
        if (host === 'api.github.com' && (m = /^\/repos\/(.+)\/releases$/.exec(path))) {
            const total = counts[`github-releases:${m[1]}`];
            const seed = m[1].length * 1000;
            return respond(`github-releases:${m[1]}`, () => json([
                { draft: false, assets: [
                    { id: seed + 1, name: 'plugin.zip', download_count: Math.floor(total / 2) },
                    { id: seed + 2, name: 'checksums.txt', download_count: 500 },
                ] },
                { draft: false, assets: [{ id: seed + 3, name: 'plugin-1.0.ZIP', download_count: total - Math.floor(total / 2) }] },
                { draft: true, assets: [{ id: seed + 4, name: 'draft.zip', download_count: 1000 }] },
            ]));
        }
        if (host === 'registry.npmjs.org') {
            return respond(`npm:${path.slice(1)}`, () => json({ name: path.slice(1), time: { created: `${npmFirstPublished}T18:57:37.279Z` } }));
        }
        if (host === 'api.npmjs.org' && (m = /^\/downloads\/point\/last-day\/(.+)$/.exec(path))) {
            return respond(`npm:${m[1]}`, () => json({ downloads: 3, start: npmThrough, end: npmThrough, package: m[1] }));
        }
        if (host === 'api.npmjs.org' && (m = /^\/downloads\/point\/(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})\/(.+)$/.exec(path))) {
            const [, start, end, pkg] = m;
            const total = counts[`npm:${pkg}`];
            const lifetime = daysBetween(npmFirstPublished, npmThrough);
            const perDay = Math.floor(total / lifetime);
            const share = end === npmThrough ? total - perDay * (lifetime - daysBetween(start, end)) : perDay * daysBetween(start, end);
            return respond(`npm:${pkg}`, () => json({ downloads: share, start, end, package: pkg }));
        }
        return json({ message: `unfaked ${url}` }, 500);
    };
    return { client: createClient({ fetchImpl, retryDelayMs: 0 }), requested };
}

const byKey = (document) => Object.fromEntries(document.sources.map((row) => [row.key, row]));

test('lists the fifteen configured sources', () => {
    assert.deepEqual(listSources(config).map((source) => source.key), Object.keys(REFERENCE));
});

test('publishes a total that matches the 2026-12-04 reference snapshot and its rows', async () => {
    const { client } = fakeRegistries();
    const { document, failures } = await refresh({ config, client, now: new Date('2026-12-04T05:17:00Z') });

    assert.deepEqual(failures, []);
    assert.equal(document.complete, true);
    assert.equal(document.total, REFERENCE_TOTAL);
    assert.equal(document.sources.reduce((sum, row) => sum + row.downloads, 0), document.total);
    assert.deepEqual(Object.fromEntries(document.sources.map((row) => [row.key, row.downloads])), REFERENCE);
    assert.equal(document.refreshedAt, '2026-12-04T05:17:00Z');
});

test('links every row to its source', async () => {
    const { client } = fakeRegistries();
    const rows = byKey((await refresh({ config, client })).document);

    assert.equal(rows['packagist:escalated-dev/escalated-laravel'].url, 'https://packagist.org/packages/escalated-dev/escalated-laravel/stats.json');
    assert.equal(rows['npm:@escalated-dev/escalated'].url, 'https://www.npmjs.com/package/@escalated-dev/escalated');
    assert.equal(rows['rubygems:escalated'].url, 'https://rubygems.org/api/v1/gems/escalated.json');
    assert.equal(rows['github-releases:escalated-dev/escalated-wordpress'].url, 'https://api.github.com/repos/escalated-dev/escalated-wordpress/releases?per_page=100');
    assert.equal(rows['pypi:escalated-django'].url, pypiQueryUrl('escalated-django'));
    for (const row of Object.values(rows)) assert.match(row.url, /^https:\/\//);
});

test('exposes the dated npm queries behind each npm total', async () => {
    const { client } = fakeRegistries();
    const row = byKey((await refresh({ config, client })).document)['npm:@escalated-dev/escalated'];

    assert.deepEqual(row.queries, [{
        start: '2026-02-08',
        end: '2026-12-03',
        downloads: 16522,
        url: 'https://api.npmjs.org/downloads/point/2026-02-08:2026-12-03/@escalated-dev/escalated',
        complete: false,
    }]);
    assert.equal(row.through, '2026-12-03');
});

test('publishes no total until every source has a valid count', async () => {
    const { client } = fakeRegistries({ failing: { 'rubygems:escalated': json({}, 503) } });
    const { document } = await refresh({ config, client });

    assert.equal(document.complete, false);
    assert.equal(document.total, null);
    assert.equal(byKey(document)['rubygems:escalated'].downloads, null);

    const retry = await refresh({ config, previous: document, client: fakeRegistries().client });
    assert.equal(retry.document.total, REFERENCE_TOTAL);
});

test('keeps the last good count and its timestamp when a source fails or is rate limited', async () => {
    const first = await refresh({ config, client: fakeRegistries().client, now: new Date('2026-12-04T05:17:00Z') });

    const higher = Object.fromEntries(Object.entries(REFERENCE).map(([key, count]) => [key, count + 10]));
    const { client } = fakeRegistries({
        counts: higher,
        failing: {
            'packagist:escalated-dev/escalated-laravel': new Response('upstream down', { status: 503 }),
            'github-releases:escalated-dev/escalated-plugin-slack': json({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' }),
            'npm:@escalated-dev/locale': json({ error: 'Too many requests' }, 429),
        },
    });
    const { document, failures } = await refresh({ config, previous: first.document, client, now: new Date('2026-12-05T05:17:00Z') });
    const rows = byKey(document);
    const errors = Object.fromEntries(failures.map((failure) => [failure.key, failure.error]));

    assert.match(errors['github-releases:escalated-dev/escalated-plugin-slack'], /Rate limited/);
    assert.match(errors['npm:@escalated-dev/locale'], /Rate limited/);
    assert.match(errors['packagist:escalated-dev/escalated-laravel'], /HTTP 503/);

    for (const key of Object.keys(errors)) {
        assert.equal(rows[key].downloads, REFERENCE[key]);
        assert.equal(rows[key].stale, true);
        assert.equal(rows[key].fetchedAt, '2026-12-04T05:17:00Z');
        assert.equal(rows[key].attemptedAt, '2026-12-05T05:17:00Z');
    }
    assert.equal(rows['rubygems:escalated'].downloads, REFERENCE['rubygems:escalated'] + 10);
    assert.equal(rows['rubygems:escalated'].stale, false);
    assert.equal(document.total, REFERENCE_TOTAL + 12 * 10);
    assert.equal(document.refreshedAt, '2026-12-05T05:17:00Z');

    const recovered = await refresh({ config, previous: document, client: fakeRegistries({ counts: higher }).client });
    assert.equal(recovered.document.sources.filter((row) => row.stale).length, 0);
    assert.equal(recovered.document.total, REFERENCE_TOTAL + 15 * 10);
});

test('keeps the last good count when a source answers with something that is not a count', async () => {
    const first = await refresh({ config, client: fakeRegistries().client });
    const { client } = fakeRegistries({
        failing: {
            'packagist:escalated-dev/locale': json({ downloads: { total: 'lots' } }),
            'rubygems:escalated': json({ downloads: 0 }),
            'pypi:escalated-django': json({ exception: 'Code: 42. DB::Exception: bad query' }),
        },
    });
    const { document, failures } = await refresh({ config, previous: first.document, client });
    const errors = Object.fromEntries(failures.map((failure) => [failure.key, failure.error]));

    assert.ok(errors['packagist:escalated-dev/locale']);
    assert.match(errors['rubygems:escalated'], /Reported 0 downloads/);
    assert.match(errors['pypi:escalated-django'], /ClickHouse rejected the query/);
    assert.equal(document.total, REFERENCE_TOTAL);
});

test('recomputes the total from the rows so repeated refreshes cannot inflate it', async () => {
    let document = null;
    for (let i = 0; i < 3; i++) {
        document = (await refresh({ config, previous: document, client: fakeRegistries().client })).document;
    }
    assert.equal(document.total, REFERENCE_TOTAL);
    assert.equal(document.sources.length, 15);
});

test('splits an npm lifetime into contiguous, non-overlapping windows of at most 365 days', () => {
    const windows = npmWindows('2023-03-10', '2026-12-03');

    assert.equal(windows[0][0], '2023-03-10');
    assert.equal(windows.at(-1)[1], '2026-12-03');

    let days = 0;
    windows.forEach(([start, end], i) => {
        const length = daysBetween(start, end);
        assert.ok(length > 0 && length <= 365, `${start}:${end} is ${length} days`);
        days += length;
        if (i > 0) assert.equal(Date.parse(start) - Date.parse(windows[i - 1][1]), 86400000);
    });

    assert.equal(days, daysBetween('2023-03-10', '2026-12-03'));
    assert.deepEqual(npmWindows('2026-12-03', '2026-12-03'), [['2026-12-03', '2026-12-03']]);
    assert.deepEqual(npmWindows('2026-12-04', '2026-12-03'), []);
});

test('sums multi-window npm totals and reuses completed windows on the next refresh', async () => {
    const windowQueries = (urls) => urls.filter((url) => /\/downloads\/point\/\d{4}.*\/@escalated-dev\/escalated$/.test(decodeURIComponent(url)));

    const first = fakeRegistries({ npmFirstPublished: '2024-01-15', npmThrough: '2026-12-03' });
    const { document } = await refresh({ config, client: first.client });
    const row = byKey(document)['npm:@escalated-dev/escalated'];

    assert.equal(row.downloads, REFERENCE['npm:@escalated-dev/escalated']);
    assert.deepEqual(row.queries.map((query) => `${query.start}:${query.end}`), ['2024-01-15:2025-01-13', '2025-01-14:2026-01-13', '2026-01-14:2026-12-03']);
    assert.equal(windowQueries(first.requested).length, 3);

    // A day later only the open window is asked for again.
    const second = fakeRegistries({ npmFirstPublished: '2024-01-15', npmThrough: '2026-12-04' });
    await refresh({ config, previous: document, client: second.client });
    const asked = windowQueries(second.requested);
    assert.equal(asked.length, 1);
    assert.match(decodeURIComponent(asked[0]), /2026-01-14:2026-12-04/);
});

test('counts each uploaded release zip once across pages and skips drafts and other files', async () => {
    const pages = {
        'https://api.github.com/repos/escalated-dev/escalated-wordpress/releases?per_page=100': json(
            [{ draft: false, assets: [{ id: 1, name: 'escalated.zip', download_count: 40 }, { id: 2, name: 'escalated.tar.gz', download_count: 99 }] }],
            200,
            { link: '<https://api.github.com/repositories/1/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/releases?per_page=100&page=2>; rel="last"' },
        ),
        // Asset 1 again (a release moved between pages) must not count twice.
        'https://api.github.com/repositories/1/releases?per_page=100&page=2': json(
            [{ draft: false, assets: [{ id: 1, name: 'escalated.zip', download_count: 40 }, { id: 3, name: 'escalated-1.2.zip', download_count: 39 }] }],
        ),
    };
    const client = createClient({ fetchImpl: async (url) => pages[url] ?? json({}, 404), retryDelayMs: 0 });
    const { document } = await refresh({ config: { 'github-releases': ['escalated-dev/escalated-wordpress'] }, client });

    assert.equal(document.sources[0].downloads, 79);
    assert.equal(document.sources[0].zipAssets, 2);
    assert.equal(document.total, 79);
});

test('sends the GitHub token only to the GitHub API', async () => {
    const seen = [];
    const client = createClient({
        githubToken: 'test-token',
        retryDelayMs: 0,
        fetchImpl: async (url, init) => {
            seen.push([new URL(url).host, init.headers.Authorization ?? null]);
            return json({});
        },
    });
    await refresh({ config, client });

    assert.ok(seen.some(([host]) => host === 'api.github.com'));
    for (const [host, auth] of seen) {
        assert.equal(auth, host === 'api.github.com' ? 'Bearer test-token' : null, host);
    }
});

test('builds a runnable ClickHouse query url for PyPI over complete UTC days', () => {
    const url = new URL(pypiQueryUrl('escalated-django'));

    assert.equal(url.origin, 'https://sql-clickhouse.clickhouse.com');
    assert.equal(url.searchParams.get('user'), 'play');
    assert.equal(url.searchParams.get('query'), "SELECT sum(count) AS downloads, max(date) AS through_date FROM pypi.pypi_downloads_per_day WHERE project = 'escalated-django' AND date < toDate(now('UTC')) FORMAT JSON");
    assert.throws(() => pypiQueryUrl("x' OR 1=1 --"));
});

test('retries a dropped connection before giving up', async () => {
    let calls = 0;
    const client = createClient({
        retryDelayMs: 0,
        fetchImpl: async () => {
            calls++;
            if (calls < 3) throw new TypeError('fetch failed');
            return json({ downloads: 5 });
        },
    });
    const { document } = await refresh({ config: { rubygems: ['escalated'] }, client });
    assert.equal(calls, 3);
    assert.equal(document.total, 5);
});
