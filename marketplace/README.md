# Plugin market index

`index.json` is a DSH plugin market index in format 1. It feeds the Web **Discover**
page and the `plugin_market` tool; installing from it goes through the same
`plugin_manager` install path as any other bundle.

The format-1 validator (`@deepseek-ai/dsh-plugin-market-index`) checks this document.
Rules worth knowing:

- `title` is required, `metadata`, `description`, plugin `title`/`description`/`icon`
  are optional; localized text needs an `en` entry.
- Every plugin `name` must be a valid npm package name; versions are exact SemVer and
  unique per plugin.
- A version installs from `npm` (`name@version`, optionally with a `registry`) or from
  `git` (`https` repository, full 40-hex commit, optional `path` of the package
  directory). A relative `icon` resolves against the index URL.
- `publishTimestamp` is Unix seconds.
- `engines.dsh` must match the package's own `engines.dsh`.

## Hosting

The index must be reachable over HTTP(S) without credentials, query, or fragment.
GitHub Pages is the simplest option:

1. Repository **Settings** → **Pages** → deploy from branch `main`, folder `/ (root)`.
2. Add the index URL in DSH: **Plugins** → **Custom plugin indexes** → Discover →
   add `https://sergio-rudenko.github.io/dsh-plugins/marketplace/index.json`.

`https://raw.githubusercontent.com/sergio-rudenko/dsh-plugins/main/marketplace/index.json`
also works: the Host parses the body as JSON regardless of the served content type.
A tag-pinned URL is not supported by the index source field, so serve the branch.

## Adding a release

Append to the plugin's `versions` array (newest first is not required; the validator
sorts by SemVer):

```json
{
  "version": "0.2.0",
  "publishTimestamp": 1796850842,
  "source": { "type": "npm" },
  "engines": { "dsh": ">=0.2.0" }
}
```

For a Git source:

```json
{
  "version": "0.2.0",
  "publishTimestamp": 1796850842,
  "source": {
    "type": "git",
    "url": "https://github.com/sergio-rudenko/dsh-plugins",
    "commit": "0123456789abcdef0123456789abcdef01234567",
    "path": "packages/dsh-jlink"
  },
  "engines": { "dsh": ">=0.2.0" }
}
```

The install spec the index yields for it is
`git+https://github.com/sergio-rudenko/dsh-plugins.git#<commit>&path:/packages/dsh-jlink`.

## Validate

```bash
node --input-type=module -e "
import { readFileSync } from 'node:fs'
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
const url = 'https://sergio-rudenko.github.io/dsh-plugins/marketplace/index.json'
console.log(JSON.stringify(parseMarketIndex(JSON.parse(readFileSync('marketplace/index.json', 'utf8')), url), null, 2))
"
```

`@deepseek-ai/dsh-plugin-market-index` ships with DSH; install it into the checkout
when running the check outside a DSH profile.
