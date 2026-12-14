Discover project and user runtime skills without loading full skill content.

<instruction>
- Searches only custom runtime skill locations: nearest project `.skc/skills`; then, under the home directory, canonical `<config>/agent/skills`, configured legacy `<config>/skills`, and historical legacy `.skc/skills`; then every directory listed in `skills.customDirectories` (searched whenever `skills.enabled` is on, reported as `user` scope). `<config>` is the home-relative directory name from `SKC_CONFIG_DIR`, then `SKC_CONFIG_DIR`, then `.skc`; even an absolute-looking configured name is joined beneath `<home>`. Duplicate names use that exact precedence. Built-in, bundled, and internal workflow skills are intentionally excluded.
- `query` matches when every word appears in the name, description, or use conditions. Use one or two domain words (`rust testing`, `bun`, `migration`) rather than a sentence.
- Returns thin metadata only: name, description, source scope, path, and use conditions when present.
- When zero candidates are returned because discovery config is disabled (`skills.enabled`, `skills.enableSkcProject`, `skills.enableSkcUser`), the result carries a `notice` explaining which setting blocked the search — an empty result without a `notice` means the searched scopes genuinely contain no matching skills.
- To load a selected skill's full `SKILL.md`, invoke it through the existing `skill` tool with the exact `name` returned here.
</instruction>

Input:
- `query` (optional): words to match against skill name, description, source, or use conditions.
- `source` (optional): `all`, `project`, or `user`.
- `limit` (optional): maximum results, 1-50.
