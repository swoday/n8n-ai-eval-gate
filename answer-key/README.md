# Acceptance key (sealed 8 Dec 2026)

- The 26 cases and the contract checks were authored and sealed on 8 Dec 2026, before any build-agent run. That sealing order is the maintainer's own account and cannot be verified from this repository.
- The key files are held privately and are not published in this repository, so the graded runs recorded in `evidence/` cannot be re-run here.
- `SEALED.sha256` lists hashes of those privately held files. A reader cannot re-check them without the files. It shows the key was fixed, not that it was fixed before the build.
- Bundle digest (sha256 of `SEALED.sha256`) = `3eb6224a7eed503b7edde2397786a22f7655bb4cfcf88a582724e59c8eeb1af9`
- Blindness: during build runs the sealed files were moved out of the project to a maintainer-only hold directory, the build agent's settings denied reads of the key paths and git history commands, and the brief told it not to look. The files were restored from the hold directory after the run and the sha256 values were re-checked.
