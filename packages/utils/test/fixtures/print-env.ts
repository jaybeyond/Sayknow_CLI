// Prints the environment names given as arguments, as this process received them.
console.log(JSON.stringify(Object.fromEntries(process.argv.slice(2).map(name => [name, process.env[name] ?? null]))));
