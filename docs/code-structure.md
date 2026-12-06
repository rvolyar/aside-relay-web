# Relay code structure review

This pass removed parallel implementations where both paths made the same decision. It kept the behavior exercised by Relay's device and daemon tests.

| Area | Decision |
| --- | --- |
| Chat transport | Keep HTTP fallback and WebSocket streaming. The server now creates a new run through one function and uses one receipt format. The frontend validates each socket event by its operation. |
| Draft recovery | Store the prompt, attachments, and starting message sequence together. Socket notifications and status polling use one completion path. Remove the older pagination path from the chat hook. |
| Sidebar | Use the same pending edits for the recent and expanded lists. The expanded sidebar still owns its native cursor and filters. A live comparison found that only 16 of the first 30 positions matched across the two lists. The current recent endpoint returned previews on all 30 rows. The native endpoint returned none in the preview field. |
| Transcript history | Keep the SQLite, file, and native turn readers. They cover different stored conversations and have different cursor semantics. Older subagent conversations rely on the native turn reader. |
| Outgoing queue | Keep the persisted Relay queue and Aside's queue adapter. Relay needs its own receipt when Aside accepts a request before its native queue entry can be identified. The Lean model and Python conformance check cover this boundary. |
| Browser | Share finite screenshot decoding and object URL cleanup. Keep the preview policies for floating frames, explicit control refreshes, and the live grid. Launch and browser repair now share native binding discovery. |
| Workspace | Use typed field definitions for the repeated preferences. Keep the explicit routes for operations such as approving a prompt, turning over a browser tab, editing permissions, and signing out a device. Each operation carries its own identifiers and validation. |
| Files and presentation | Keep media-specific preview behavior and the remaining Mermaid asset. Remove the unused classic Highlight.js builds and Remix Icon sprite. The React UI uses Lowlight and Lucide. |
| Authentication and notifications | Keep private pairing, credential revalidation, and delivery receipts at their existing boundaries. Foreground presence and push subscriptions have independent lifetimes. |

Read-only proposals from two independent reviewers agreed on the shared run-completion path and the unused pagination. The independent judge preferred the proposal that preserved distinct transport ordering. The implementation also took the proposal to remove duplicate pin and rename notifications.

Across tracked TypeScript and TSX under `web/src` and the root Python modules, the baseline was 20,706 physical lines and 6,082 counted decision points. The final source has 20,471 lines and 5,985 decision points. Counts exclude tests, vendored assets, generated code, and build tooling. Decision points include conditional expressions, conditionals, logical operators, loops, exception handlers, and switch or match cases. The 1,793 deleted lines of vendored files are separate. The product-wide reduction falls short of 2×.

## Lint rules

Run `npm run lint` for the same checks as CI. Type-aware Oxlint rejects `any` flowing into typed code, unsafe assertions, non-null assertions, and incomplete switches over unions. TypeScript also reports unused local variables and parameters.

Run `npm run lint:complexity` to see functions over the cyclomatic complexity or nesting limits. CI caps the existing warnings at 34. The browser and response parsers and shared refresh loop have lower limits enforced as errors.

The anti-slop ruleset informed the choice to reject assertions that bypass validation. Relay still narrows input at JSON and browser boundaries. The configuration uses built-in Oxlint rules. [Anti-slop ruleset](https://github.com/dmmulroy/anti-slop) · [Oxlint type-aware rules](https://oxc.rs/docs/guide/usage/linter/type-aware) · [Cyclomatic complexity rule](https://eslint.org/docs/latest/rules/complexity.html)
