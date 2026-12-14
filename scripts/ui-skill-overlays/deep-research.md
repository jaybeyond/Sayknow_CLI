## SKC: how this bundled copy runs

- In SKC, spawn parallel research tracks using the `task` tool with `agent: "architect"` (or `"planner"`) and `specialty: "research"` so dedicated research models run read-only in parallel.
- Use SKC's available `web_search`, `fetch`, and `browser` tools (or local codebase search tools when researching the repository).
- Write long synthesis reports under `.skc/` when an artifact path is appropriate, or answer directly in chat for concise requests.
- It is not a workflow skill and does not use `skc state`.
