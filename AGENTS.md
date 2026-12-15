# dsh-session-studio — agent notes

## Domain docs

Single-context: `GLOSSARY.md` at the repo root is the vocabulary for session deletion,
archive, orphan subagent sessions, and sidebar workspace ordering.

## Tests

Offline suites live under `test/`; run them with `node test/<name>.mjs`.
`test/service-contract-check.mjs` reads the shipped `app.asar` and needs `DSH_ASAR`
set when DSH is installed outside its default paths.
