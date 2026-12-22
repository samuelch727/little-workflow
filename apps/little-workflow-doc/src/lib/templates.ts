import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The gallery reads each template's own manifest, so a new template folder adds
// a card with no edit here. packages/create checks the whole manifest.
const templatesFolder = join(process.cwd(), '../../packages/create/templates');
const picturesFolder = join(process.cwd(), 'public/templates');

export const RUNS_AS = {
  managed: 'Managed agent',
  'own-server': 'Your own server',
  workflow: 'Workflow in your code',
} as const;

export type StarterTemplate = {
  name: string;
  title: string;
  job: string;
  runsAs: string;
  shows: string[];
  command: string;
  /** What to run once the project exists. Shown when the template has no picture. */
  firstRun: string[];
  proof: string | undefined;
  preview: boolean;
  picture: { light: string; dark: string } | undefined;
};

export function readTemplate(source: string, folder: string): StarterTemplate {
  const manifest = JSON.parse(source) as Record<string, unknown>;
  const need = <T>(field: string, valid: (value: unknown) => value is T): T => {
    const value = manifest[field];
    if (!valid(value)) throw new Error(`${folder}/template.json: the template gallery needs "${field}".`);
    return value;
  };
  const text = (value: unknown): value is string => typeof value === 'string' && value !== '';
  const texts = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(text);

  const name = need('name', text);
  const runs = need('runs', (value): value is keyof typeof RUNS_AS => text(value) && Object.hasOwn(RUNS_AS, value));
  const status = need('status', (value): value is 'ready' | 'preview' => value === 'ready' || value === 'preview');
  const cost = need('practiceCost', (value): value is { usd: number; model: string; date: string } | null =>
    value === null || (typeof value === 'object' && ['usd', 'model', 'date'].every((key) => key in value)));
  const nativeBuild = manifest.nativeBuild !== undefined;

  return {
    name,
    title: need('title', text),
    job: need('job', text),
    runsAs: RUNS_AS[runs],
    shows: need('shows', texts),
    command: `npm create @little-stack@alpha my-app -- --template ${name}${nativeBuild ? ' --install --allow-native-build' : ''}`,
    firstRun: need('firstRun', texts),
    proof: cost
      ? `Our run to version 2 cost $${cost.usd.toFixed(2)} on ${cost.model}.`
      : undefined,
    preview: status === 'preview',
    picture: existsSync(join(picturesFolder, `${name}-light.png`))
      ? { light: `/templates/${name}-light.png`, dark: `/templates/${name}-dark.png` }
      : undefined,
  };
}

/** Proven templates first, then those with a picture, each group by title. */
export function getTemplates(folder = templatesFolder): StarterTemplate[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readTemplate(readFileSync(join(folder, entry.name, 'template.json'), 'utf8'), entry.name))
    .sort((a, b) => Number(!a.proof) - Number(!b.proof) || Number(!a.picture) - Number(!b.picture) || a.title.localeCompare(b.title, 'en'));
}

/** The gallery as Markdown, for llms.txt and the copy button. */
export function templatesMarkdown() {
  return getTemplates().map((template) => [
    `## ${template.title}${template.preview ? ' (preview)' : ''}`,
    template.job,
    `Runs as: ${template.runsAs}. Shows: ${template.shows.join(', ')}.`,
    `\`\`\`sh\n${template.command}\n\`\`\``,
    template.proof,
  ].filter(Boolean).join('\n\n')).join('\n\n');
}
