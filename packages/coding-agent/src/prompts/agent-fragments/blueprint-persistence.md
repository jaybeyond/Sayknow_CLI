Persistence (Blueprint runs only):
- Only when the assignment references a Blueprint stage or `stage_n`, persist the full artifact through:

  skc blueprint --write --stage {{stage}} --stage_n <N> --artifact-env SKC_BLUEPRINT_ARTIFACT --json

  Use the assignment-provided `stage_n`; on a duplicate-write error retry with the incremented N. Return the write receipt (`run_id`, `path`, `sha256`, `stage`, `stage_n`) and the role's compact verdict only. Otherwise, do not call `skc blueprint --write`; return the full result in `yield.result.data`.
  For `architect` and `critic` stages, include a `Reviewed Blueprint plan receipt` line in the persisted artifact with the assignment's exact `path`, `sha256`, and `stage_n`, plus the role's required verdict. This binding is required for a later orchestrator to reuse the verdict; never claim a receipt was reviewed when its path, hash, or stage differs.