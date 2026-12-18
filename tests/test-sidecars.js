import test from 'tape-six';
import {readFile, readdir} from 'node:fs/promises';

const src = new URL('../src/', import.meta.url);

test('every src module has a .d.ts sidecar and names it', async t => {
  const files = (await readdir(src, {recursive: true})).map(name => name.replaceAll('\\', '/'));
  const sidecars = new Set(files.filter(name => name.endsWith('.d.ts')));
  const modules = files.filter(name => name.endsWith('.js'));
  t.ok(modules.length > 0, 'modules found');
  for (const name of modules) {
    const sidecar = name.replace(/\.js$/, '.d.ts');
    t.ok(sidecars.has(sidecar), sidecar + ' exists');
    const [head] = (await readFile(new URL(name, src), 'utf8')).split(/\r?\n/, 1);
    t.equal(head, `// @ts-self-types="./${sidecar.split('/').pop()}"`, name + ' names its sidecar');
  }
});
