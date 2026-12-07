# Contributing

Bug reports and pull requests are welcome. Please keep the add-on free of anything specific
to one installation.

## Development

See [Development](README.md#development) in the README. Before opening a pull request run
`npm test` and `npm run validate`; the CI workflow runs both (and builds the archive) for
every pull request.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/). The type decides the next
version:

| Prefix | Example | Version |
| --- | --- | --- |
| `fix:` | `fix: keep volume ramp when the player reports late` | patch (0.1.0 → 0.1.1) |
| `feat:` | `feat: offer radio stations` | minor (0.1.0 → 0.2.0) |
| `feat!:` or `BREAKING CHANGE:` in the body | | minor while below 1.0, major after |
| `docs:`, `test:`, `chore:`, `ci:`, `refactor:` | `docs: fix installation steps` | no release |

When a pull request is squash-merged, its title becomes the commit message, so give the
title the same form.

## Releases

Releases are automated with [release-please](https://github.com/googleapis/release-please)
(`.github/workflows/release.yml`):

1. Every push to `main` updates an open pull request named *chore(main): release x.y.z*. It
   bumps the version in `package.json`, `package-lock.json` and
   `free-at-home-metadata.json` and lists the changes in `CHANGELOG.md`.
2. When a release is wanted, merge that pull request. This creates the tag `vx.y.z` and the
   GitHub release; the workflow then tests, builds and attaches
   `cz.zimacek.freeathome.musicassistant-x.y.z.tar` to it.

Never edit the version by hand. Unreleased fixes simply accumulate in the release pull
request until it is merged.
