# AI Code Review (GitHub Action)

Reusable GitHub Action that posts an OpenRouter-powered code review on pull requests. On later pushes it does an **incremental** review: only the diff since the last bot review, plus a check of which prior findings are still open.

## Prerequisites

In each **consumer** repo (or org):

1. Create a secret named `OPENROUTER_API_KEY` with your [OpenRouter](https://openrouter.ai/) key.
2. Ensure Actions can write PR comments (`pull-requests: write` — included in the examples below).

No checkout of your app code is required; the action reads the PR diff via the GitHub API.

## Quick start (recommended): reusable workflow

Add `.github/workflows/ai-review.yml` in the consumer repo:

```yaml
name: AI Code Review

on:
  pull_request:
    branches: [main]
    types: [opened, synchronize]

jobs:
  review:
    uses: professor-eggs/gh-action-llm-review/.github/workflows/ai-review.yml@v1
    secrets:
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    # Or, if the secret exists under the same name in this repo/org:
    # secrets: inherit
```

Optional inputs:

```yaml
jobs:
  review:
    uses: professor-eggs/gh-action-llm-review/.github/workflows/ai-review.yml@v1
    with:
      model: deepseek/deepseek-v4-pro:floor   # any OpenRouter model id
      node-version: '22'
      continue-on-error: true                # default; review failures won't block merges
    secrets:
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

## Alternative: composite action

If you want the job defined in the consumer repo (custom concurrency, extra steps, etc.):

```yaml
name: AI Code Review

on:
  pull_request:
    branches: [main]
    types: [opened, synchronize]

concurrency:
  group: ai-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    runs-on: ubuntu-latest
    continue-on-error: true
    permissions:
      contents: read
      pull-requests: write
    steps:
      - name: AI Code Review
        uses: professor-eggs/gh-action-llm-review@v1
        with:
          openrouter-api-key: ${{ secrets.OPENROUTER_API_KEY }}
          # optional:
          # model: deepseek/deepseek-v4-pro:floor
          # github-token: ${{ secrets.GITHUB_TOKEN }}
          # pr-number: ${{ github.event.pull_request.number }}
          # head-sha: ${{ github.event.pull_request.head.sha }}
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `openrouter-api-key` | yes | — | OpenRouter API key |
| `github-token` | no | `${{ github.token }}` | Needs `pull-requests: write` to post comments |
| `pr-number` | no | PR from the event payload | Pull request number |
| `head-sha` | no | PR head SHA from the event | Used for incremental review markers |
| `model` | no | `deepseek/deepseek-v4-pro:floor` | OpenRouter model id |
| `node-version` | no | `22` | Node.js version for the review script |

## Secrets

| Secret | Required | Where | Description |
| --- | --- | --- | --- |
| `OPENROUTER_API_KEY` | yes | Consumer repo or org | OpenRouter API key |
| `REVIEW_GITHUB_TOKEN` | no | Consumer (reusable workflow only) | Override token; otherwise uses `GITHUB_TOKEN` |

`GITHUB_TOKEN` is provided automatically by Actions. Do **not** put OpenRouter keys in the workflow YAML.

## Pinning versions

Always pin to a release tag (or commit SHA), not `@main`:

```yaml
uses: professor-eggs/gh-action-llm-review@v1
# or
uses: professor-eggs/gh-action-llm-review/.github/workflows/ai-review.yml@v1
```

Moving tag `v1` tracks the latest compatible 1.x release. For stricter pins use a full semver tag such as `@v1.0.0`.

## How incremental review works

1. Each posted comment includes a hidden marker: `<!-- ai-review: sha=<HEAD> round=<N> -->`.
2. Only comments from `github-actions[bot]` are trusted (prevents forged markers).
3. On the next run, if that SHA is still an ancestor of HEAD, only the incremental diff is sent, along with the previous review text, so the model can mark findings addressed vs still open.
4. Otherwise a full PR diff review is performed.

Review failures use `continue-on-error` by default so a flaky model call does not block merges.

## Org-wide rollout

1. Add `OPENROUTER_API_KEY` as an **organization secret** (or environment secret) and grant access to the repos that should use the action.
2. Copy the thin consumer workflow above into each repo, or distribute it via a shared template / org ruleset.
3. Pin `@v1` (or a specific `@v1.x.y`) everywhere.

## Releasing this action (maintainers)

After merging to `main`:

```bash
git tag v1.0.0
git push origin v1.0.0
git tag -f v1 v1.0.0
git push -f origin v1
```

Consumers on `@v1` pick up the new release when you move the `v1` tag; consumers on `@v1.0.0` stay pinned.

## License

MIT — see [LICENSE](LICENSE).
