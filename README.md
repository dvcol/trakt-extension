<h1 align="center">Welcome to Side Trakt 👋</h1>
<p>
  <img src="https://img.shields.io/badge/pnpm-12.31.0-blue.svg" />
  <img src="https://img.shields.io/badge/node-26.15.1-blue.svg" />
  <a href="https://github.com/dvcol/trakt-extension#readme" target="_blank">
    <img alt="Documentation" src="https://img.shields.io/badge/documentation-yes-brightgreen.svg" />
  </a>
  <a href="https://github.com/dvcol/trakt-extension/graphs/commit-activity" target="_blank">
    <img alt="Maintenance" src="https://img.shields.io/badge/Maintained%3F-yes-green.svg" />
  </a>
  <a href="https://github.com/dvcol/trakt-extension/blob/master/LICENSE" target="_blank">
    <img alt="License: MIT" src="https://img.shields.io/github/license/dvcol/trakt-extension" />
  </a>
 <a href="https://paypal.me/dvcol/5" target="_blank">
    <img alt="donate" src="https://img.shields.io/badge/Donate%20€-PayPal-brightgreen.svg" />
  </a>
</p>

> Side-trakt is a powerful Chrome extension designed to seamlessly access your trakt.tv collections and lists. With Side-trakt, you can effortlessly browse, track, and manage your favorite shows and movies directly from your web browser.

> Whether you're exploring new content, tracking your progress, or updating your history, Side-trakt allows you to consult, mark as watched, or add to your collection with just a few clicks.

> Please consider supporting the development of [trakt.tv](https://trakt.tv/vip) and/or [tmdb](https://www.themoviedb.org/) as they are integral to this extension's functionality.

## Prerequisites

Use Node.js 26.15.1 from [`.node-version`](.node-version) and pnpm 12.31.0 from [`package.json`](package.json) for development and CI. The published library keeps its existing Node.js support range.

Use `pnpm pack` to package the library. Its [packing hook](.pnpmfile.mjs) keeps Vue for the declarations in `dist/lib`. Consumers do not need to install the dependencies bundled into the PWA and extension.

Run `pnpm run type:check` to check the Vue projects and build tools. Vue and ESLint still depend on the TypeScript 6 compiler API. The build scripts use the `typescript-native` alias for TypeScript 7. Both packages provide a binary named `tsc`, so the scripts select each compiler explicitly.

Run `pnpm run lint:oxlint` for the Node preparation scripts, lint configurations and command-line integration tests. ESLint remains active across the project while the Vite config and Vue application migrate. The standalone package consumer is type-checked against the packed library by `test:package`.

## Install

```sh
pnpm install --frozen-lockfile
```

## Usage

```sh
pnpm dev
```

Set `PORT` to use a different local port. Vite stops if the port is occupied so the three extension views always use the same origin as the manifest. After changing the background worker or manifest, reload the unpacked extension in Chrome.

See [package.json](https://github.com/dvcol/trakt-extension/blob/main/package.json) for other useful scripts.

## Run tests

```sh
pnpm test:unit
```

Run `pnpm run test:regression` to compare behavior with 1.36.5. Use `pnpm run test:regression:target` to see which reported bugs still reproduce. The target run exits with failures while those bugs remain open. See the [regression baseline](docs/regression-baseline.md) for the reference results and upgrade procedure.

Run `pnpm run build:web` followed by `pnpm run test:package` to check the packed library in an isolated TypeScript consumer. The check covers TypeScript 6 and 7 with Bundler and NodeNext resolution, with and without Chrome types. Run it before building the extension, which clears `dist`.

The [v2 migration](https://github.com/dvcol/trakt-extension/issues/210) uses [Trakt HTTP client 2.3.0](https://github.com/dvcol/trakt-http-client/releases/tag/v2.3.0) for Trakt requests, including browser and device login and session renewal. The extension serializes renewal across views with Web Locks and persists the new grant before retrying a read. Without Web Locks, coordination is limited to one document. The PWA and extension use the public Trakt client ID with PKCE. Set `VITE_TRAKT_PRODUCTION_ID` for both builds. A failed session save can recover from a matching local record. If both stores are full, retry in the original page before closing it. Run `pnpm run test:build` to bundle the public client and exercise OAuth, history and cancellation with intercepted requests. Verify redirect recovery and the proxy on each browser target.

The pinned Fetch transport and Trakt patches work together. They isolate cancellation on browsers without [AbortSignal.any](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/any_static) or [throwIfAborted](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/throwIfAborted). The fallback constructs a Request to follow each signal without sending it. Keep the two patches in sync until both libraries support these browsers. Recheck that a cancelled waiter leaves the shared refresh running and a cancelled write never reaches the network after a rate limit.

The web client stores a [single PKCE attempt](https://developer.trakt.tv/docs/pkce) in session storage through the SDK’s `OAuthAttemptStore`. The app consumes a matching attempt once and orders grant writes across clients. The SDK checks the redirect and the 15-minute lifetime. Keep authorization in the same tab. Open separate windows without an opener to avoid copying session storage. The Chrome extension uses a separate redirect.

Run `pnpm run test:build` to check extension preparation in temporary directories, including missing inputs and development script URLs.

After `pnpm run build`, run `pnpm run pack:extension` and `pnpm run test:extension` with `zip` and `unzip` available. The tests unpack `dist/trakt-extension.zip` and check its manifest, views, imports and background worker with simulated Chrome APIs.

After `pnpm run build:web`, run `pnpm run test:pwa` to verify the generated registration, scope, navigation fallback and cache revisions. Run this before the extension build clears `dist`.

## Continuous integration

The [build workflow](.github/workflows/build.yml) uses [shared setup](https://github.com/dvcol/ci-tools/tree/v2.0.0/actions/setup) and the [shared package tasks](https://github.com/dvcol/ci-tools/blob/v2.0.0/.github/workflows/package.yml). The local matrix preserves the four exact check names required on `main`.

`pnpm exec turbo run test:package` builds the web app and checks the PWA before testing the packed library. `pnpm run test:package` checks an existing web build. `pnpm exec turbo run ci:extension` builds and verifies the Chrome ZIP. Run these tasks separately because both builds clear `dist`. Pull requests use the test configuration without deployment secrets.

### Release and retry

For a dry run, dispatch [Build](.github/workflows/build.yml) on the candidate branch and enable `rehearse-release`. The read-only job builds a local patch tag with a placeholder Trakt ID. It creates a second patch tag on the runner, checks that the later checkout and a mismatched tag fail, then rebuilds the first tag. It compares the saved web tree, packed library, notes and extension ZIP byte for byte. It uses no production credentials and uploads nothing.

Run [Release](.github/workflows/release.yml) from `main`. Leave the tag empty for a new version. The [shared checks](https://github.com/dvcol/ci-tools/blob/v2.0.0/.github/workflows/package.yml) run first. The [shared version calculator](https://github.com/dvcol/ci-tools/blob/v2.0.0/version.ts) skips delivery when there are no releasable commits. The workflow rechecks the versioned packages before using the existing `CI_TOKEN` to push the release commit and its annotated tag together.

The [Publish workflow](.github/workflows/publish.yml) uses the ZIP and npm archive from that commit. It uploads the ZIP to the Chrome Web Store as a draft. Use `skip-store` to skip that upload and `skip-npm` to skip npm publication.

The Chrome Web Store v2 API reuses the existing `CHROME_WEB_STORE_CLIENT_ID`, `CHROME_WEB_STORE_CLIENT_SECRET` and `CHROME_WEB_STORE_REFRESH_TOKEN` secrets. It also requires the publisher ID for the account that owns Side Trakt. Copy it from [Publisher → Settings](https://developer.chrome.com/docs/webstore/using-api) in the Chrome Web Store dashboard. In [Actions repository variables](https://github.com/dvcol/trakt-extension/settings/variables/actions), add `CHROME_WEB_STORE_PUBLISHER_ID`. A repository secret with that name takes precedence. The extension ID identifies the item and is configured separately.

The release checks the selected destinations before creating a tag. npm uses the existing `NPM_TOKEN` secret.

After an interruption, supply the existing `vX.Y.Z` tag and skip any completed store upload. The workflow verifies the tag against main history and checks the published files before retrying. It refuses to overwrite different bytes. Tags created before this workflow require their original release artifacts. Pages uses the saved web build only while its commit is still current on `main`.

Run `pnpm run test:build` with Git, Bash, jq, OpenSSL and sha256sum available to exercise release selection and interrupted transfers offline.

## Author

- Github: [@dvcol](https://github.com/dvcol)

## 🤝 Contributing

Contributions, issues and feature requests are welcome!<br />Feel free to check [issues page](https://github.com/dvcol/trakt-extension/issues).

## Show your support

Give a ⭐️ if this project helped you!

 <a href="https://paypal.me/dvcol/5" target="_blank">
    <img alt="donate" src="https://img.shields.io/badge/Donate%20€-PayPal-brightgreen.svg" />
  </a>

## Download

- [Github Releases](https://github.com/dvcol/trakt-extension/releases)
- [Download Side Trakt (companion app for Trakt.tv)](https://chrome.google.com/webstore/detail/side-trakt-companion-app/pdodapikbijcfickiofjkjgkkmlcnbba)

 <a href="https://chrome.google.com/webstore/detail/side-trakt-companion-app/pdodapikbijcfickiofjkjgkkmlcnbba" target="_blank">
    <img alt="chrome-webstore" src="https://dvcol.github.io/trakt-extension/chrome-store.png" />
 </a>

## 📝 License

This project is [MIT](https://github.com/dvcol/trakt-extension/blob/master/LICENSE) licensed.

---

_This README was generated with ❤️ by [readme-md-generator](https://github.com/kefranabg/readme-md-generator)_
