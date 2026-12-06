/**
 * Genera els àudios MP3 (Projecte AINA / Matxa) de tots els capítols/episodis d'un llibre,
 * un darrere l'altre, saltant automàticament les pàgines especials (dedicatòria, epígraf)
 * i els capítols que ja tinguin `audio:` definit.
 *
 * Després de cada capítol, desa immediatament la línia `audio:` al fitxer `.md`
 * perquè el progrés no es perdi mai encara que s'interrompi a mitges.
 *
 * Ús:
 *   node scripts/generar-llibre-matxa.mjs <carpeta-llibre> [veu] [accent] [ritme]
 *
 * Exemple:
 *   node scripts/generar-llibre-matxa.mjs aixo_mai
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [, , bookFolder, speaker = 'grau', accent = 'central', rate = '1.04'] = process.argv;

if (!bookFolder) {
  console.error('Ús: node scripts/generar-llibre-matxa.mjs <carpeta-llibre> [veu] [accent] [ritme]');
  process.exit(1);
}

const contentDir = path.join('src', 'content', 'relats', bookFolder);
const audioFolderName = bookFolder.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
const publicAudioDir = path.join('public', 'audio', 'relats', audioFolderName);

if (!fs.existsSync(contentDir)) {
  console.error(`No existeix la carpeta: ${contentDir}`);
  process.exit(1);
}

const files = fs
  .readdirSync(contentDir)
  .filter((f) => f.endsWith('.md'))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

const targets = [];
for (const file of files) {
  const fullPath = path.join(contentDir, file);
  const raw = fs.readFileSync(fullPath, 'utf8');
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) continue;
  const fm = fmMatch[1];

  // Saltem pàgines especials sense cos narratiu (dedicatòria, epígraf)
  if (/^tipus:\s*["']?(dedicatoria|epigraf)["']?\s*$/m.test(fm)) {
    continue;
  }
  // Saltem si ja té àudio enllaçat
  if (/^audio:\s*/m.test(fm)) {
    console.log(`⏭️  Saltat (ja té àudio): ${file}`);
    continue;
  }

  const baseName = path.basename(file, '.md').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  targets.push({
    file,
    fullPath,
    mp3RelUrl: `/audio/relats/${audioFolderName}/${baseName}.mp3`,
    mp3DiskPath: path.join(publicAudioDir, `${baseName}.mp3`),
  });
}

console.log(`📚 Llibre "${bookFolder}": ${targets.length} peces pendents de locutar.\n`);

for (let i = 0; i < targets.length; i++) {
  const t = targets[i];
  console.log(`\n=== [${i + 1}/${targets.length}] ${t.file} ===`);

  execFileSync(
    process.execPath,
    ['scripts/generar-audio-matxa.mjs', t.fullPath, t.mp3DiskPath, speaker, accent, rate],
    { stdio: 'inherit' }
  );

  // Enllacem immediatament `audio:` al frontmatter del .md
  const raw = fs.readFileSync(t.fullPath, 'utf8');
  if (!/^audio:\s*/m.test(raw)) {
    const updated = raw.replace(
      /^(---\r?\n[\s\S]*?)(\r?\n---)/,
      `$1\naudio: "${t.mp3RelUrl}"$2`
    );
    fs.writeFileSync(t.fullPath, updated, 'utf8');
    console.log(`✓ Enllaçat audio: "${t.mp3RelUrl}" a ${t.file}`);
  }
}

console.log(`\n🎉 Totes les ${targets.length} peces de "${bookFolder}" completades!`);
