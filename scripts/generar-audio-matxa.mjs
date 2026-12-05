/**
 * Generador d'àudio en català amb Projecte AINA / Matxa (BSC)
 * Utilitza l'API pública de l'Space oficial a Hugging Face:
 * https://huggingface.co/spaces/projecte-aina/matxa-alvocat-tts-ca
 *
 * Ús:
 *   node scripts/generar-audio-matxa.mjs <fitxer.md> <sortida.wav> [veu] [accent]
 *
 * Exemple:
 *   node scripts/generar-audio-matxa.mjs "src/content/blog/Una gran descoberta.md" "public/audio/blog/una-gran-descoberta-grau.wav" grau central
 *
 * Veus disponibles (accent central): grau (masculina), elia (femenina)
 */

import fs from 'node:fs';
import path from 'node:path';
import { Mp3Encoder } from '@breezystack/lamejs';

const SPACE_BASE = 'https://projecte-aina-matxa-alvocat-tts-ca.hf.space';

const [, , inputMdPath, outputPath, speaker = 'grau', accent = 'central', lengthScaleArg = '1.04'] = process.argv;
const lengthScale = Math.min(1.1, Math.max(0.8, Number(lengthScaleArg) || 1.04));

if (!inputMdPath || !outputPath) {
  console.error('Ús: node scripts/generar-audio-matxa.mjs <fitxer.md> <sortida.mp3|wav> [veu] [accent] [ritme 0.8-1.1]');
  process.exit(1);
}

function extractTitleAndParagraphs(markdownRaw) {
  let title = '';
  let body = markdownRaw;

  const fmMatch = markdownRaw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (fmMatch) {
    const fm = fmMatch[1];
    body = fmMatch[2];
    const titleMatch = fm.match(/^title:\s*["']?(.+?)["']?\s*$/m);
    if (titleMatch) {
      title = titleMatch[1].trim();
    }
  }

  // Eliminem definicions de notes al peu ([^1]: ...)
  body = body.replace(/^\[\^\d+\]:.*$/gm, '');
  // Eliminem referències de notes al peu dins del text ([^1])
  body = body.replace(/\[\^\d+\]/g, '');
  // Eliminem etiquetes HTML (imatges, etc.) i entitats d'espaiat (&emsp;, &nbsp;)
  body = body.replace(/<[^>]+>/g, '');
  body = body.replace(/&(emsp|ensp|nbsp|thinsp);/gi, ' ');
  // Eliminem barres invertides de salt de línia Markdown (\ al final de línia)
  body = body.replace(/\\\s*$/gm, '');
  // Eliminem imatges Markdown (![alt](url))
  body = body.replace(/!\[[^\]]*\]\([^)]+\)/g, '');
  // Eliminem enllaços Markdown conservant el text
  body = body.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Eliminem adreces URL crues (p. ex. ">> https://www.youtube.com/...") perquè no les llegeixi en veu alta
  body = body.replace(/\s*>>\s*https?:\/\/\S+/g, '.');
  body = body.replace(/https?:\/\/\S+/g, '');
  // Eliminem marcadors d'èmfasi i encapçalaments Markdown
  body = body.replace(/^#{1,6}\s+/gm, '');
  body = body.replace(/(\*\*|__|\*|_)/g, '');
  // Eliminem cites (>)
  body = body.replace(/^>\s*/gm, '');
  // Eliminem emojis i parèntesis buits que quedin (p. ex. "(🎧)")
  body = body.replace(/\p{Extended_Pictographic}/gu, '');
  body = body.replace(/\(\s*\)/g, '');

  const paragraphs = body
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 0);

  return { title, paragraphs };
}

function splitLongSentence(sentence, maxLen) {
  if (sentence.length <= maxLen) return [sentence];
  // Tallem per comes o punt i coma si una frase sola és massa llarga per a Matxa
  const clauses = sentence.split(/(?<=[,;:])\s+/);
  const parts = [];
  let current = '';

  for (const c of clauses) {
    if ((current + ' ' + c).trim().length <= maxLen) {
      current = (current + ' ' + c).trim();
    } else {
      if (current) parts.push(current);
      current = c;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function splitIntoChunks(text, maxLen = 220) {
  if (text.length <= maxLen) return [text];
  // Només tallem en finals de frase seguits d'espai (mai en decimals com "2.8")
  const rawSentences = text.split(/(?<=[.!?…])\s+/);
  const units = rawSentences.flatMap((s) => splitLongSentence(s.trim(), maxLen)).filter(Boolean);

  const chunks = [];
  let current = '';

  for (const u of units) {
    if ((current + ' ' + u).trim().length <= maxLen) {
      current = (current + ' ' + u).trim();
    } else {
      if (current) chunks.push(current);
      current = u;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function callGradioQueue(fnIndex, data, sessionHash) {
  const joinRes = await fetch(`${SPACE_BASE}/gradio_api/queue/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      data,
      event_data: null,
      fn_index: fnIndex,
      session_hash: sessionHash,
    }),
  });

  if (!joinRes.ok) {
    throw new Error(`Error a /queue/join (fn ${fnIndex}): HTTP ${joinRes.status}`);
  }

  const sseRes = await fetch(
    `${SPACE_BASE}/gradio_api/queue/data?session_hash=${encodeURIComponent(sessionHash)}`
  );
  if (!sseRes.ok) {
    throw new Error(`Error llegint /queue/data: HTTP ${sseRes.status}`);
  }

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const msg = JSON.parse(line.slice(6));
      if (msg.msg === 'process_completed') {
        reader.cancel().catch(() => {});
        if (!msg.success) {
          throw new Error(`Gradio ha retornat error: ${JSON.stringify(msg)}`);
        }
        return msg.output?.data;
      }
    }
  }

  throw new Error('La connexió SSE de Gradio s’ha tancat abans de completar');
}

async function synthesizeChunk(text, accentName, spkName, sessionHash, temperature = 0.2, lengthScale = 0.92, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const outputData = await callGradioQueue(
        0,
        [text, accentName, spkName, temperature, lengthScale],
        sessionHash
      );

      const fileInfo = Array.isArray(outputData) ? outputData[0] : outputData;
      const audioUrl = fileInfo?.url || (fileInfo?.path ? `${SPACE_BASE}/gradio_api/file=${fileInfo.path}` : null);
      if (!audioUrl) {
        throw new Error(`No s'ha trobat URL d'àudio a la resposta: ${JSON.stringify(outputData)}`);
      }

      const audioRes = await fetch(audioUrl);
      if (!audioRes.ok) {
        throw new Error(`Error descarregant àudio: HTTP ${audioRes.status}`);
      }

      return Buffer.from(await audioRes.arrayBuffer());
    } catch (err) {
      if (attempt === retries) throw err;
      console.log(`    Reintentant fragment (${attempt}/${retries})...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('El fitxer rebut no és un WAV vàlid');
  }

  let offset = 12;
  let sampleRate = 22050;
  let numChannels = 1;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let pcmData = null;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;

    if (chunkId === 'fmt ') {
      audioFormat = buf.readUInt16LE(chunkStart);
      numChannels = buf.readUInt16LE(chunkStart + 2);
      sampleRate = buf.readUInt32LE(chunkStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkStart + 14);
    } else if (chunkId === 'data') {
      pcmData = buf.subarray(chunkStart, chunkStart + chunkSize);
      break;
    }

    offset = chunkStart + chunkSize + (chunkSize % 2);
  }

  if (!pcmData) {
    throw new Error('No s’ha trobat el bloc de dades PCM dins el WAV');
  }

  return { audioFormat, numChannels, sampleRate, bitsPerSample, pcmData };
}

function buildWav(pcmChunks, format) {
  const totalDataLength = pcmChunks.reduce((sum, b) => sum + b.length, 0);
  const header = Buffer.alloc(44);
  const byteRate = format.sampleRate * format.numChannels * (format.bitsPerSample / 8);
  const blockAlign = format.numChannels * (format.bitsPerSample / 8);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + totalDataLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(format.audioFormat, 20);
  header.writeUInt16LE(format.numChannels, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(format.bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(totalDataLength, 40);

  return Buffer.concat([header, ...pcmChunks]);
}

function pcmToInt16(fullPcm, format) {
  const bytesPerSample = format.bitsPerSample / 8;
  const sampleCount = Math.floor(fullPcm.length / bytesPerSample);
  const samples = new Int16Array(sampleCount);

  if (format.audioFormat === 3 && format.bitsPerSample === 32) {
    // 32-bit IEEE float PCM
    for (let i = 0; i < sampleCount; i++) {
      const f = fullPcm.readFloatLE(i * 4);
      samples[i] = Math.max(-32768, Math.min(32767, Math.round(f * 32767)));
    }
  } else if (format.bitsPerSample === 24) {
    // 24-bit signed little-endian PCM (format habitual de Matxa / alVoCat)
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = fullPcm.readInt16LE(i * 3 + 1);
    }
  } else if (format.bitsPerSample === 16) {
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = fullPcm.readInt16LE(i * 2);
    }
  } else {
    throw new Error(`Format PCM no suportat per a MP3: ${format.bitsPerSample}-bit (format ${format.audioFormat})`);
  }

  return samples;
}

function encodeMp3(pcmChunks, format, kbps = 64) {
  const fullPcm = Buffer.concat(pcmChunks);
  const samples = pcmToInt16(fullPcm, format);

  const encoder = new Mp3Encoder(format.numChannels, format.sampleRate, kbps);
  const mp3Data = [];
  const blockSize = 1152;

  for (let i = 0; i < samples.length; i += blockSize) {
    const chunk = samples.subarray(i, i + blockSize);
    const mp3buf = encoder.encodeBuffer(chunk);
    if (mp3buf.length > 0) {
      mp3Data.push(Buffer.from(mp3buf));
    }
  }

  const endBuf = encoder.flush();
  if (endBuf.length > 0) {
    mp3Data.push(Buffer.from(endBuf));
  }

  return Buffer.concat(mp3Data);
}

function createSilenceBuffer(ms, format) {
  const bytesPerSample = format.bitsPerSample / 8;
  const numSamples = Math.round((format.sampleRate * ms) / 1000);
  return Buffer.alloc(numSamples * format.numChannels * bytesPerSample);
}

async function main() {
  const raw = fs.readFileSync(inputMdPath, 'utf8');
  const { title, paragraphs } = extractTitleAndParagraphs(raw);

  const segments = [];
  if (title) {
    segments.push({ text: title + '.', pauseAfterMs: 750 });
  }

  for (const p of paragraphs) {
    const chunks = splitIntoChunks(p, 220);
    chunks.forEach((chunk, idx) => {
      segments.push({
        text: chunk,
        pauseAfterMs: idx === chunks.length - 1 ? 520 : 180,
      });
    });
  }

  console.log(`Generant àudio amb Matxa (${accent} / ${speaker}, ritme ${lengthScale}) — ${segments.length} fragments...`);

  const sessionHash = 'scriptum_' + Math.random().toString(36).slice(2, 12);
  // Inicialitzem l'accent a la sessió perquè Gradio habiliti els parlants corresponents
  await callGradioQueue(3, [accent], sessionHash);

  let wavFormat = null;
  const pcmParts = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    console.log(`  [${i + 1}/${segments.length}] "${seg.text.slice(0, 65)}${seg.text.length > 65 ? '...' : ''}"`);
    const wavBuf = await synthesizeChunk(seg.text, accent, speaker, sessionHash, 0.2, lengthScale);
    const parsed = parseWav(wavBuf);

    if (!wavFormat) {
      wavFormat = {
        audioFormat: parsed.audioFormat,
        numChannels: parsed.numChannels,
        sampleRate: parsed.sampleRate,
        bitsPerSample: parsed.bitsPerSample,
      };
    }

    pcmParts.push(parsed.pcmData);
    if (i < segments.length - 1 && seg.pauseAfterMs > 0) {
      pcmParts.push(createSilenceBuffer(seg.pauseAfterMs, wavFormat));
    }
  }

  const totalPcmBytes = pcmParts.reduce((sum, b) => sum + b.length, 0);
  const durationSec = Math.round(
    totalPcmBytes / (wavFormat.sampleRate * wavFormat.numChannels * (wavFormat.bitsPerSample / 8))
  );

  const isMp3 = outputPath.toLowerCase().endsWith('.mp3');
  const finalBuf = isMp3 ? encodeMp3(pcmParts, wavFormat, 64) : buildWav(pcmParts, wavFormat);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, finalBuf);

  const sizeLabel =
    finalBuf.length >= 1024 * 1024
      ? `${(finalBuf.length / (1024 * 1024)).toFixed(2)} MB`
      : `${Math.round(finalBuf.length / 1024)} KB`;
  console.log(`✓ Fet! Guardat a ${outputPath} (${sizeLabel}, ~${durationSec}s)`);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
