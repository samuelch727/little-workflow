#!/usr/bin/env node
// Root skills are the only source; package-local skills are disposable prepack output.
import { cpSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../../', import.meta.url));

/** Prepack target -> package directory and the root skills it ships. */
export const packageSkills = {
  'little-harness': { directory: 'little-harness', names: ['little-harness'] },
  'little-workflow': { directory: 'little-workflow', names: ['little-workflow'] },
  littledb: { directory: 'littledb-client', names: ['littledb', 'littledb-migrate'] },
};

export function preparePackageSkill(target, root = repository) {
  if (!Object.hasOwn(packageSkills, target)) {
    throw new Error(`Expected one of ${Object.keys(packageSkills).join(', ')}.`);
  }
  const { directory, names } = packageSkills[target];
  const destination = join(root, 'packages', directory, 'skills');
  const sources = names.map(name => join(root, 'skills', name));
  // Refuse symlinks and special files rather than following them into a release.
  function validate(path) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) if (entry !== '.DS_Store') validate(join(path, entry));
    } else if (!stat.isFile()) {
      throw new Error('Package skill sources must contain only regular files and directories.');
    }
  }
  sources.forEach(validate);
  // Clear stale generated files so a removed source cannot survive into the tarball.
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  for (const source of sources) {
    cpSync(source, join(destination, basename(source)), {
      recursive: true, dereference: false, filter: path => basename(path) !== '.DS_Store',
    });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error(`Usage: prepare-package-skill.mjs ${Object.keys(packageSkills).join('|')}`);
  preparePackageSkill(process.argv[2]);
}
