# Releases and versioning

Releases and versioning explains how Fieldline numbers its versions, how the changelog is written, how to cut a release, and where upgrade notes go.

## Version numbers

Fieldline uses [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.

- **PATCH** for fixes that change no behaviour anyone relies on.
- **MINOR** for new features that keep everything below working as before.
- **MAJOR** for an incompatible change to anything below.

### What the version covers

Since 1.0.0 these are stable, and an incompatible change to them needs a new major version:

- The REST API as described by `openapi/openapi.json`: paths, methods, request and response fields, status codes and error codes. New optional fields and new endpoints are not breaking.
- Webhook deliveries and `GET /events`: CloudEvents attributes, event `type` strings and their `data` fields. New event types and new fields are not breaking.
- Environment variables and their defaults, and the `fieldline` command-line commands.
- Stored data: an upgrade migrates it forward on start, with no manual step.

Not covered: the HTML pages and their layout, log lines, the `/_test` hooks, and anything under `internal/`.

The current version is **1.0.0**. Three files hold it and must match:

- `package.json` (`"version"`)
- `frontend/package.json` (`"version"`)
- `internal/version/version.go` (`Version`), which the server uses, for example in the geocoder's User-Agent

`go test ./internal/version` fails if the three differ, so CI catches a missed bump.

Releases are tagged `vX.Y.Z`. See [Cutting a release](#cutting-a-release).

## The changelog

[`CHANGELOG.md`](../../CHANGELOG.md) follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/).

- Newest release first. An `## [Unreleased]` heading sits at the top, always, even when it is empty.
- Each release has a heading with its version and date: `## [0.2.0] – 2026-12-21`.
- Entries are grouped under **Added**, **Changed**, **Deprecated**, **Removed**, **Fixed** and **Security**, in that order, and only the groups that apply.
- Write each entry for the person running Fieldline, not for the developer. Say what they will see or must do.
- Anything that changes an existing install (a renamed setting, a migration, a changed event `source`, a refused request) goes in **Changed** or **Removed**, and is explained in [upgrading](../upgrading.md).
- Security fixes go in **Security**, even when they are small, so operators can find them.

Add entries to `[Unreleased]` as you merge changes. Do not leave the release notes until release day.

## Upgrade notes

[`docs/upgrading.md`](../upgrading.md) holds what an existing install must know. It has a checklist, the breaking changes, the migrations that run on start, renamed settings, and one-time steps for local containers. A release that changes any of these updates that page in the same change, not later. [Admin tasks](admin-tasks.md#upgrade) gives the routine upgrade steps.

## Cutting a release

Work from an up-to-date `main` where CI is green.

1. **Check.** Run the checks in [Development](development.md#checks-before-a-change). `npm run fe:types` must leave no diff in `frontend/src/shared/api-types.ts`.
2. **Bump the version** in `package.json` and `frontend/package.json`. Also set `Version` in `internal/version/version.go`; all three must say the same version. `npm version X.Y.Z --no-git-tag-version` in each folder changes the version and the lock file together.
3. **Move the notes.** In `CHANGELOG.md`, leave `## [Unreleased]` empty at the top and put its entries under `## [X.Y.Z] – YYYY-MM-DD`. Use the release date.
4. **Read the upgrade notes.** Update `docs/upgrading.md` for anything that changes an existing install, and check that every migration since the last release is listed.
5. **Merge to `main`.** Open a pull request with the version bump, the notes and the upgrade notes, and wait for CI to pass.
6. **Let CI publish it.** The **Release** workflow (`.github/workflows/release.yml`) runs on every push to `main` that changes `package.json`. If no `vX.Y.Z` tag exists for the version, it tags the merge commit and creates the GitHub release with the version's changelog section as its notes. It stops if that section is missing. It can also be run by hand from the Actions tab.

   To do the same by hand instead, tag the merge commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag -a vX.Y.Z -m "Fieldline X.Y.Z"
   git push origin vX.Y.Z
   ```

7. **By hand only: create the GitHub release** for the tag. Its notes are the version's section of the changelog:

   ```bash
   notes=$(mktemp)
   awk '/^## \[X\.Y\.Z\]/{f=1; next} /^## \[/{f=0} f' CHANGELOG.md > "$notes"
   gh release create vX.Y.Z --title "Fieldline X.Y.Z" --notes-file "$notes"
   ```

   Replace `X.Y.Z` in the `awk` pattern and the `gh` line.

8. **Check the wiki.** The **Publish wiki** workflow updates the GitHub Wiki when `docs/wiki/` changes on `main`. See [Publishing the wiki](#publishing-the-wiki).

After the tag, start the next cycle by adding a new empty `## [Unreleased]` heading if it is not already there.

## Publishing the wiki

The GitHub Wiki is a separate git repository. `scripts/publish-wiki.sh` copies the pages from `docs/wiki/` into it, rewrites their links for the wiki, and pushes. The source of truth is `docs/wiki/` in this repository, so edit it there, not in the Wiki tab.

Before the first run, enable the Wiki in the repository's settings and create one page in the web interface. GitHub creates the wiki's git repository only after that. The script says so if the repository is missing.

The **Publish wiki** GitHub Actions workflow (`.github/workflows/wiki.yml`) runs the script on every push to `main` that changes `docs/wiki/`, and can be run by hand from the Actions tab (**Run workflow**). To publish from your own machine instead:

```bash
scripts/publish-wiki.sh               # from the repository root
DRY_RUN=1 scripts/publish-wiki.sh DIR # writes the converted pages to DIR and does not push
```

## Related pages

- [Development](development.md): the checks a release must pass, and CI.
- [Upgrading from Field JMS](../upgrading.md): the upgrade notes.
- [Admin tasks](admin-tasks.md#upgrade): upgrading an install.
- [Changelog](../../CHANGELOG.md): the release notes.
- [Decisions and known gaps](decisions-and-known-gaps.md): what the next release should address.
