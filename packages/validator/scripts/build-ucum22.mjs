import { createRequire } from 'node:module';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as tar from 'tar';
import * as esbuild from 'esbuild';
import { readAuthorityFile, sha256, vendorRoot, verifyUcumAuthority } from './ucum22-authority.mjs';

const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const output = process.argv.length === 4 && process.argv[2] === '--out' ? process.argv[3] : undefined;
const header = '/*! Generated UCUM 2.2 syntax backend from pinned public definitions and UCUM-LHC 7.1.10. See UCUM22.NOTICE.md and ucum22.manifest.json. */\n';
const inside = (root, path) => { const child = relative(root, path); return child === '' || (!child.startsWith(`..${sep}`) && child !== '..' && !isAbsolute(child)); };

async function prepareOutput() {
  if (!output || !isAbsolute(output) || output !== join(dirname(output), output.split(sep).at(-1))) {
    throw new Error('Usage: node packages/validator/scripts/build-ucum22.mjs --out <new absolute directory>');
  }
  const parent = await realpath(dirname(output));
  if (parent !== dirname(output) || inside(await realpath(sourceRoot), output)) throw new Error('A separate canonical output path is required');
  await mkdir(output, { mode: 0o700 });
}

async function unpackSource(archive, compiler) {
  let entries = 0; let expandedBytes = 0;
  await tar.t({ file: archive, strict: true, onReadEntry(entry) {
    entries += 1; expandedBytes += entry.size;
    if (entries > 256 || expandedBytes > 4 * 1024 * 1024 || !Number.isSafeInteger(entry.size) || entry.size < 0
      || !['File', 'Directory'].includes(entry.type) || !entry.path.startsWith('package/')
      || entry.path.includes('\\') || entry.path.split('/').includes('..')) throw new Error('Unsafe UCUM source archive');
  } });
  await mkdir(compiler, { mode: 0o700 });
  await tar.x({ file: archive, cwd: compiler, strip: 1, strict: true, noMtime: true,
    filter: path => /^package\/(?:source-cjs\/[A-Za-z]+\.js|LICENSE\.md|package\.json)$/.test(path) });
}

function replaceOnce(contents, needle, replacement) {
  if (contents.split(needle).length !== 2) throw new Error('Pinned UCUM compiler source changed');
  return contents.replace(needle, replacement);
}

async function compileDefinitions(compiler, manifest, nodePaths) {
  const importer = join(compiler, 'source-cjs/ucumXmlDocument.js');
  const original = await readFile(importer, 'utf8');
  if (sha256(original) !== '4320ae965eaed5f5372d9a741cf78f29709b6e5dab8ad49f4d2b96c51bd7c6bc') {
    throw new Error('Pinned UCUM definition importer changed');
  }
  await writeFile(join(compiler, 'source-cjs/ucumXmlDocument.node24.cjs'),
    replaceOnce(original, 'class UcumXmlDocument {', 'let UcumXmlDocument = class {'), { flag: 'wx' });
  const data = join(output, 'data');
  await mkdir(data);
  for (const [input, target] of [['ucum-2.2-essence.xml', 'ucum-essence.xml'], ['ucum-nlm-2.1-essence.xml', 'ucum-nlm-2.1-essence.xml']]) {
    await writeFile(join(data, target), await readAuthorityFile(vendorRoot, `source/${input}`), { flag: 'wx' });
  }
  await copyFile(fileURLToPath(new URL('./ucum22-definitions.cjs', import.meta.url)), join(compiler, 'build-definitions.cjs'));
  const child = spawnSync(process.execPath, ['--max-old-space-size=256', 'build-definitions.cjs'], {
    cwd: compiler, env: { ...process.env, NODE_PATH: nodePaths.join(sep === '/' ? ':' : ';') },
    encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  if (child.error || child.status !== 0) throw new Error(`UCUM definition compilation failed (${child.status ?? child.error?.code})`);
  const definitions = await readFile(join(data, 'ucumDefs.min.json'));
  if (sha256(definitions) !== manifest.generation.definitionJsonSha256) throw new Error('UCUM generated definitions differ from their receipt');
  // Runtime source expects its definition table beside the extracted compiler.
  await mkdir(join(compiler, 'data'));
  await copyFile(join(data, 'ucumDefs.min.json'), join(compiler, 'data/ucumDefs.min.json'));
  return sha256(definitions);
}

function syntaxPatches() {
  return { name: 'pinned-ucum-syntax-conformance', setup(builder) {
    builder.onLoad({ filter: /source-cjs[\\/](?:unitTables|prefixTables)\.js$/ }, async args => {
      const keys = args.path.endsWith('unitTables.js')
        ? ['unitNames_', 'unitCodes_', 'unitStrings_', 'unitDimensions_', 'unitSynonyms_', 'dimVecIndexToBaseUnit_']
        : ['byCode_', 'byValue_'];
      let contents = await readFile(args.path, 'utf8');
      for (const key of keys) contents = replaceOnce(contents, `this.${key} = {};`, `this.${key} = Object.create(null);`);
      return { contents, loader: 'js', resolveDir: dirname(args.path) };
    });
    builder.onLoad({ filter: /source-cjs[\\/]unitString\.js$/ }, async args => ({
      contents: replaceOnce(await readFile(args.path, 'utf8'),
        "if (origUnit && origUnit.source_ == 'LOINC') origUnit = null;",
        "if (origUnit && (origUnit.source_ == 'LOINC' || (!origUnit.isMetric_ && !origUnit.isBase_))) origUnit = null;"),
      loader: 'js', resolveDir: dirname(args.path),
    }));
  } };
}

async function main() {
  const { manifest, manifestSha256 } = await verifyUcumAuthority();
  if (esbuild.version !== manifest.generation.esbuildVersion) throw new Error('The pinned esbuild compiler is required');
  await prepareOutput();
  const compiler = join(output, 'compiler');
  const require = createRequire(import.meta.url);
  const backendRequire = createRequire(require.resolve('@lhncbc/ucum-lhc'));
  const nodePaths = backendRequire.resolve.paths('xmldoc');
  if (!nodePaths) throw new Error('UCUM compiler dependency paths unavailable');
  const archive = join(output, 'ucum-lhc-7.1.10.tgz');
  await writeFile(archive, await readAuthorityFile(vendorRoot, 'source/ucum-lhc-7.1.10.tgz'), { flag: 'wx' });
  await unpackSource(archive, compiler);
  const definitionSha256 = await compileDefinitions(compiler, manifest, nodePaths);
  const entry = join(compiler, 'syntax-entry.cjs');
  await writeFile(entry, "const { UcumLhcUtils } = require('./source-cjs/ucumLhcUtils.js');\nexports.validateUnitString = (code, suggestions) => UcumLhcUtils.getInstance().validateUnitString(code, suggestions);\n", { flag: 'wx' });
  const built = await esbuild.build({ entryPoints: [entry], nodePaths,
    platform: 'node', format: 'cjs', target: manifest.generation.target, bundle: true, minify: true,
    legalComments: 'eof', metafile: true, write: false, drop: ['console'], plugins: [syntaxPatches()] });
  const outputs = Object.values(built.metafile.outputs);
  if (built.outputFiles.length !== 1 || outputs.length !== 1 || outputs[0].imports.length !== 0) throw new Error('UCUM runtime must have no external imports');
  const artifact = Buffer.concat([Buffer.from(header), built.outputFiles[0].contents]);
  const expected = manifest.runtimeFiles.find(record => record.file === 'ucum22.cjs');
  if (sha256(artifact) !== expected.sha256 || artifact.length !== expected.bytes) throw new Error('UCUM syntax artifact was not reproduced byte for byte');
  await writeFile(join(output, 'ucum22.cjs'), artifact, { flag: 'wx' });
  for (const file of ['ucum22.d.cts', 'UCUM22.NOTICE.md', 'ucum22.manifest.json']) {
    await writeFile(join(output, file), await readAuthorityFile(vendorRoot, file), { flag: 'wx' });
  }
  await verifyUcumAuthority({ root: output, sources: false });
  await writeFile(join(output, 'reproduction.json'), JSON.stringify({ schema: 'records.ucum22-reproduction.v1',
    status: 'passed', manifestSha256, definitionSha256, artifactSha256: sha256(artifact),
    artifactBytes: artifact.length, runtimeImports: 0, installedDependenciesChanged: false,
    clinicalInputs: 0, sourceFilesChanged: false }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: 'passed', output, artifactSha256: sha256(artifact) }));
}

await main();
