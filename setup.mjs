// First step after cloning: node setup.mjs
// Plain JavaScript on purpose: an older Node cannot read the TypeScript files and would only print
// a confusing error.
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  console.error(`Proofmill için Node.js 24 ya da üstü gerekiyor; sende ${process.versions.node} var. https://nodejs.org adresinden güncelle, sonra yeniden çalıştır.`);
  process.exit(1);
}
process.argv.splice(2, 0, 'setup');
await import('./src/cli.ts');
