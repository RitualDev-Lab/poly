export function greeting() {
  return "hello from TypeScript";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(greeting());
}
