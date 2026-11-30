import { verifyUcumAuthority } from './ucum22-authority.mjs';

if (process.argv.length !== 2) throw new Error('Usage: node packages/validator/scripts/check-ucum22.mjs');
const { manifestSha256, runtimeFiles, sourceInputs } = await verifyUcumAuthority();
console.log(JSON.stringify({ check: 'ucum22-syntax-authority', status: 'passed',
  manifestSha256, runtimeFiles, sourceInputs }));
