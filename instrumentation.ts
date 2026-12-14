export function register(): void {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    console.log(JSON.stringify({ event: 'node-runtime', node: process.version }));
  }
}
