import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const kurs = fileURLToPath(new URL('../../', import.meta.url));
const repo = resolve(kurs, '..');
const skills = ['architect','financial-auditor','devils-advocate','regression-engineer','data-guardian','ux-guardian','release-controller'];
const docs = ['FINANCIAL_INVARIANTS','EDGE_CASES','ARCHITECTURE','DESIGN_LOCK','QUALITY_GATES','REGRESSION_LOG'];
const failures = [];
const policyFile = resolve(kurs, 'AGENTS.md');
const policy = existsSync(policyFile) ? readFileSync(policyFile, 'utf8') : '';
for (const name of skills) {
  const skillPath = `.agents/skills/kurs-${name}/SKILL.md`;
  const file = resolve(repo, skillPath);
  if (!existsSync(file)) { failures.push(`Missing ${file}`); continue; }
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  if (!source.startsWith(`---
name: kurs-${name}
`) || !/^description: .+/m.test(source) || source.split('---').length < 3) failures.push(`Invalid frontmatter ${file}`);
  if (!policy.includes(`\`${skillPath}\``)) failures.push(`Missing explicit Kurs task route for ${skillPath}`);
}
for (const name of docs) {
  const file = resolve(kurs,'docs/engineering', `${name}.md`);
  if (!existsSync(file) || !readFileSync(file,'utf8').trim()) failures.push(`Missing or empty ${file}`);
}
if (!policy) failures.push('Missing kurs/AGENTS.md');
else if (!policy.includes('quality-gate.mjs')) failures.push('Policy does not reference quality gate');
const repoPolicy = resolve(repo, 'AGENTS.md');
const rootInstructions = existsSync(repoPolicy) ? readFileSync(repoPolicy, 'utf8') : '';
if (!rootInstructions.includes('kurs/AGENTS.md') || !rootInstructions.includes('.agents/skills/kurs-*/SKILL.md')) {
  failures.push('Repository policy does not route to Kurs instructions and local skill files');
}
if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
else console.log(`Harness structure OK: ${skills.length} skills with explicit task routes, ${docs.length} references, repository and Kurs policy. Automatic discovery is a separate check.`);
