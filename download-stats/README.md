# Download stats

Lifetime downloads for every official Escalated package, counted once a day and
shown on [escalated.dev](https://escalated.dev) beside the GitHub stars.

- `sources.json` lists every counted package, grouped by registry. To count a new
  official package, add it there.
- `refresh.mjs` asks Packagist, npm, PyPI (through the ClickHouse public dataset),
  RubyGems and GitHub release ZIPs for each package's lifetime count. It has no
  dependencies; run the tests with `node --test download-stats/refresh.test.mjs`.
- The [Download stats workflow](../.github/workflows/download-stats.yml) runs it
  daily and commits the result to the
  [`download-stats` branch](https://github.com/escalated-dev/.github/blob/download-stats/downloads.json).
  escalated.dev syncs that file every hour.

A source that fails or is rate limited keeps its last good count, marked `stale`
with the time it was fetched. `total` is the sum of the rows and stays `null` until
every source has a valid count. Repeat downloads are counted.
