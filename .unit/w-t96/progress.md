T-96 — Show the author of incoming group MMS in get_thread.
status: complete, uncommitted
- Read the standards and repository history. Confirmed the thread formatter drops the available sender.
- Extended the existing MMS tool test. The offline run passed 24 of 25 collected under src/tools.test.ts. The group reply showed only its incoming arrow and body.
- Restored sender labels on incoming group MMS with an explicit unknown sender when absent. Updated the README and MCP tool help.
- Verified 25 of 25 collected under src/tools.test.ts with nice -n 19 npm test -- src/tools.test.ts. The temporary offline source copy matched the worktree. git diff --check passed.
- Lane must run the full suite with heavy --light -- npm test. The sandbox excludes remote jobs and live phone checks.
Ruling: Use the prior multiple-recipient rule for incoming MMS because the phone supplies recipient addresses. Incomplete lists could hide a group.
