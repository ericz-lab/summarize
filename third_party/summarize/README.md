# summarize (upstream)

This app runs the open-source `summarize` CLI by Peter Steinberger
(https://github.com/steipete/summarize, MIT, see LICENSE in this directory) for extraction only.
The CLI is not vendored: the app runs a `summarize` binary found on PATH, else
`npx -y @steipete/summarize@0.26.1`.

The summary-length guidance in `src/summary.ts` is adapted from the upstream file
`packages/core/src/prompts/summary-lengths.ts` at commit d8c49b4.
