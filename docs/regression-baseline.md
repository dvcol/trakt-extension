# Regression baseline for Side Trakt 1.36.5

[Migration map #220](https://github.com/dvcol/trakt-extension/issues/220) · [Source at 421a03c](https://github.com/dvcol/trakt-extension/tree/421a03c4e6cb5c00a748299d296fc422d21e1414) · 2026-12-27

**138 cases match the frozen release. Of those, 37 already meet the intended behavior and 101 expose a gap.** The gaps cover 56 of the 57 new bug reports plus the existing [display-name issue #183](https://github.com/dvcol/trakt-extension/issues/183). Several cases exercise the same report. The remaining new report concerns release workflows.

## Compare an upgrade

The table below records the original 138 cases. The suite also checks that scroll and update events share the mounted virtual list reference and that it clears when the list unmounts. This additional check passes in both modes.

Use Node 22.23.4 and pnpm 10.27.0 for the reference run. Install from the frozen lockfile. The reference resolved Vue 3.5.13, Pinia 2.2.4, Trakt HTTP client 1.7.0, TypeScript 5.5.4, Vite 5.4.2, Vitest 2.1.1 and jsdom 24.0.0.

```sh
pnpm install --frozen-lockfile
pnpm run test:regression
pnpm run test:regression:target
```

- The default command checks the exact observed result, including known defects. It should exit successfully on the reference stack. Normal unit discovery runs these cases too.
- The target command runs the same cases against the desired results. Its nonzero exit on 1.36.5 is expected. Check which individual cases fail and why. A different exception, timeout or lost control needs investigation even if totals match. Use `pnpm run test:regression:target -t '#188'` to inspect one report.
- Repeat both commands after each dependency batch. To shuffle, append `--sequence.shuffle --sequence.seed=1729`. Compare by case name. Once a fix is confirmed, replace the two expectations with the single required result. Keep the case and its issue number.
- Use only fixture data. The tests use synthetic profiles, mock HTTP or service boundaries, controlled clocks and deferred responses. No API credentials, Trakt writes or changes to a browser profile are required.

The normal run in UTC and the shuffled run in America/Los_Angeles agreed for all 138 cases in both modes. Calendar tests also set Europe/Paris explicitly. Every target failure was an assertion mismatch. Neither run skipped any cases.

## What the tests cover

| Suite                                                                                    |   Cases | Target failures | Reports                                                                |
| ---------------------------------------------------------------------------------------- | ------: | --------------: | ---------------------------------------------------------------------- |
| [Web startup and router readiness](../src/regression/startup.test.ts)                    |       8 |               6 | #186, #216, #221                                                       |
| [Session recovery, rotation and cache ownership](../src/regression/session.test.ts)      |      15 |              10 | #183, #186, #193, #211, #222, #223, #224                               |
| [Foreground polling, watching and writes](../src/regression/lifecycle.test.ts)           |      15 |              12 | #205, #206, #207, #215, #217, #218, #235, #236, #237, #238             |
| [Calendar dates, paging, identity and Chrome badges](../src/regression/calendar.test.ts) |      35 |              24 | #187, #188, #189, #190, #191, #196, #208, #209, #212, #213, #214, #225 |
| [Calendar anchors, row height and failed scrolls](../src/regression/scroll.test.ts)      |       8 |               6 | #188, #194, #195                                                       |
| [History, viewing identity and progress](../src/regression/history.test.ts)              |      21 |              17 | #192, #204, #230, #231, #232, #233, #243, #244                         |
| [Lists, membership and search](../src/regression/lists.test.ts)                          |      10 |               9 | #197, #198, #199, #200, #201, #202, #203                               |
| [Route restoration and Chrome menus](../src/regression/navigation.test.ts)               |       9 |               6 | #226, #227, #228, #229                                                 |
| [HTTP errors, ratings and pagination](../src/regression/client.test.ts)                  |      12 |               8 | #236, #239, #240, #241                                                 |
| [Posters and rating requests](../src/regression/media.test.ts)                           |       5 |               3 | #234, #242                                                             |
| **Total**                                                                                | **138** |         **101** | **57 distinct reports**                                                |

A failed cold refresh leaves both startup gates pending. A warm session that crosses expiry fails its first read without attempting refresh. A valid grant still works after 12 idle hours. Those cases give separate explanations to investigate when the PWA spins after resuming.

The calendar checks cover both directions, retries, reversals, overlapping identifiers and dates, corrected releases, bad dates and daylight saving transitions. A mounted list requests 130 px rows at 340 and 350 px, while Today and prepend use 145 px. That adds 210 px per 14 rows. The 351 and 390 px controls agree. The tests observe scroll requests through a virtual-list stub. The browser comparison below covers a real direction change. The device crash still needs confirmation.

## Reference evidence

- The first audit recorded 56 failing and 15 passing cases. The second recorded 62 failing and 27 passing cases per run. These diagnostic probes have separate fixtures and counts. Use the 138 cases above for upgrade comparisons.
- The original `utils/i18n.utils.test.ts` passed. The focused V8 run measured 69.44% line coverage of `utils/i18n.utils.ts`. For the new suite, the four-file sample measured 87.88% lines and 81.54% branches across `auth.store.ts`, `init-services.ts`, `calendar.store.ts` and `use-calendar.ts`. These percentages have different scopes. Whole-project coverage remains a CI check.
- [Build CI](../.github/workflows/build.yml) uses `test:unit` with coverage, ESLint, Stylelint, and the extension and web builds. Both builds run `type:check`. No retained workflow run was available for the base SHA. Preserve a new run and the exact web, custom-element and extension outputs before changing those workflows.
- The [Chrome release ZIP](https://github.com/dvcol/trakt-extension/releases/tag/v1.36.5) passed archive validation. It contains a Manifest V3 extension at 1.36.5. The [web deployment](https://dvcol.github.io/trakt-extension/) supplied the HTML, standalone manifest and library declarations. The deployed JavaScript was unavailable for archival. Local web, library and extension comparison builds use the frozen lockfile and testing environment. The verified [npm tarball](https://www.npmjs.com/package/@dvcol/trakt-extension/v/1.36.4) was 1.36.4, the latest available at capture. Npm publication is optional.
- [Release workflow #219](https://github.com/dvcol/trakt-extension/issues/219) has a separate static check. Give the [caller](../.github/workflows/release.yml) commit A and advance main to B. The [web build checks out B](../.github/workflows/publish.yml#L29) and the [ZIP build checks out A](../.github/workflows/publish.yml#L76), even with npm publication disabled. Verify the corrected workflow in a dry run with uploads, publication and deployment disabled. The observed version gap alone cannot establish the cause.

## Browser comparison

Run the built web app under `/trakt-extension/` on an isolated origin. The testing credentials alone left the route empty on both first launch and reload after service initialization failed. With successful synthetic responses for configuration, activity, a saved profile and one release today, the built app opened Calendar and retained the release on reload.

- Scroll up one page, then down past today. On December 27 the requested 14-day windows started on December 20, December 6 and January 3. The displayed rows jumped from January 1 to January 3 despite consecutive request windows (#189).
- Navigate to History in the first tab. Opening an explicit Calendar link in another tab restored History (#226). Selecting Calendar manually and reloading showed the correct release again.

## Chrome wheel regression (#497)

Open Calendar in a 1280 × 720 viewport with one airing today and the other 13 days empty. Wait for Today to settle. Record the list’s maximum offset (scroll height minus viewport height), then send a single downward wheel event of 4,200 px over the list. Hold the next responses.

- The offset should reach the recorded maximum on the first gesture. Expect one request per feed for the next interval. On #496 the list stopped two rows short (1,102 px instead of 1,392 px) and made no request.
- Release the responses. The first fully visible day should stay in place. Scroll to the top and verify that inserting earlier dates preserves the visible day and its position.
- Repeat on Releases with one film today. Check both the PWA and the unpacked extension. Use a real browser because jsdom does not apply scroll anchoring.
- In History, load two pages of 100 plays each. Hold page two as you scroll to the end of page one. Release it and confirm the last play of page one stays visible. Return to the top and check that neither page was requested twice.

## Platform checks still open

1. On installed iOS, compare a warm resume and a cold launch after an overnight wait, with a valid grant, an expired grant and an offline start. Record the pending startup step, elapsed time, refresh count, recovery UI and whether the saved grant survives. Omit credentials and personal data.
2. On the PWA and installed Chrome extension, repeat Today, rapid direction changes, overlapping dates and IDs, resizing across 350 px and failed page loads. Record the anchor, visible day, offsets and any exception with sanitized rows.
3. Exercise real popup and panel launch, worker suspension, badge updates, cross-context account switches and browser storage. Check [v2 browser compatibility #210](https://github.com/dvcol/trakt-extension/issues/210) during the client migration.
