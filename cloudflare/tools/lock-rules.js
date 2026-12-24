#!/usr/bin/env node
// Writes the R2 bucket lock rules that make each standard's commit-snapshots/
// and review-drafts/ write-once (no overwrites, no deletes), for the hosts in
// config/standards.json, to a file:
//
//   node tools/lock-rules.js <file>
//
// `npm run lock-rules:apply` writes them to dist/ and applies them, which
// replaces all lock rules on the bucket.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LOCKED_DIRS = ['commit-snapshots', 'review-drafts'];

export function lockRules(hosts) {
  return {
    rules: hosts.toSorted().flatMap(host => LOCKED_DIRS.map(dir => ({
      id: `${host}-${dir}`,
      enabled: true,
      prefix: `${host}/${dir}/`,
      condition: { type: 'Indefinite' },
    }))),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = process.argv[2];
  if (!output) {
    console.error('Usage: node tools/lock-rules.js <file>');
    process.exit(1);
  }
  const standards = new URL('../config/standards.json', import.meta.url);
  const rules = lockRules(JSON.parse(fs.readFileSync(standards, 'utf8')));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(rules, null, 2) + '\n');
  console.log(`Wrote ${output} (${rules.rules.length} rules)`);
}
