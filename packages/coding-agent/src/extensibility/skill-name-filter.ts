export function createSkillNameFilter(
	include: readonly string[],
	ignored: readonly string[],
): (name: string) => boolean {
	const includes = include.map(pattern => new Bun.Glob(pattern));
	const excludes = ignored.map(pattern => new Bun.Glob(pattern));
	return name => {
		const matches = (glob: Bun.Glob) => glob.match(name);
		return !excludes.some(matches) && (includes.length === 0 || includes.some(matches));
	};
}
