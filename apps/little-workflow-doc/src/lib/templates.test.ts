import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { getTemplates, readTemplate, templatesMarkdown } from './templates.ts';

const folder = '../../packages/create/templates';
const support = JSON.parse(readFileSync(`${folder}/support-desk/template.json`, 'utf8')) as Record<string, unknown>;

test('every template folder gets a card and a create command', () => {
  const templates = getTemplates();
  const folders = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  assert.deepEqual(templates.map(({ name }) => name).sort(), folders.sort());
  for (const { name, command, title } of templates) {
    assert.ok(command.includes(` --template ${name}`));
    assert.ok(templatesMarkdown().includes(`## ${title}`));
  }
});

test('a template that builds a native package asks for it in the command', () => {
  const { command } = readTemplate(JSON.stringify({ ...support, nativeBuild: ['better-sqlite3'] }), 'support-desk');
  assert.match(command, /--install --allow-native-build$/);
});

for (const field of ['name', 'title', 'job', 'runs', 'shows', 'firstRun', 'practiceCost', 'status']) {
  test(`a manifest without ${field} is refused`, () => {
    assert.throws(
      () => readTemplate(JSON.stringify({ ...support, [field]: undefined }), 'support-desk'),
      new RegExp(`needs "${field}"`),
    );
  });
}
