# Contributing

## Before starting work

To avoid duplicated work and keep development aligned with the project's direction:

- Discuss the proposed change in an issue before starting implementation.
- Wait for maintainer confirmation before working on an issue, even if it is already open.
- Focus on one open pull request at a time unless otherwise agreed with the maintainer.
- Avoid opening dependent or stacked pull requests without prior discussion.
- Keep pull requests focused on the agreed scope.

Pull requests submitted without prior discussion may be closed at the maintainer's discretion.

We appreciate contributions, but coordination is important to keep the project maintainable and avoid unnecessary review overhead.

## Commits

- One change per pull request. PRs are squash-merged, so the PR title becomes the commit on `main`. Write it as `<type>: <description>`, under 72 characters.
- Types: `feat` (new behaviour), `fix` (bug fix), `security`, `refactor`, `test`, `docs`, `ci`, `chore`. Only `feat`, `fix` and `security` go into the release notes, so pick the type a user would care about.
- Inside the PR, keep the commits in meaningful steps that are easy to review one by one. Squash fix-ups ("fix typo", "address review") into the commit they belong to rather than keeping your development history.
- After pushing or editing the description during review, leave a short comment saying what changed.