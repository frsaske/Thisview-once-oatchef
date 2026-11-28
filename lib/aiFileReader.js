const zlib = require('zlib');
const path = require('path');
const JSZip = require('jszip');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const MAX_DOWNLOAD_BYTES = 15 * 1024 * 1024; // 15 MB safety cap
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;     // 5 MB for base64 vision
const MAX_EXTRACTED_CHARS = 20000;

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.java',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.cs', '.go', '.rs', '.php',
  '.rb', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.ini',
  '.cfg', '.conf', '.log', '.sql', '.html', '.htm', '.css', '.scss',
  '.less', '.xml', '.svg', '.bat', '.ps1', '.env', '.gitignore',
  '.dockerfile', '.makefile', '.properties', '.gradle', '.kt', '.swift'
]);

function unwrapMessageNode(msg) {
  let node = msg;
  for (let i = 0; i < 6 && node; i++) {
    if (node.ephemeralMessage?.message) {
      node = node.ephemeralMessage.message;
    } else if (node.viewOnceMessage?.message) {
      node = node.viewOnceMessage.message;
    } else if (node.viewOnceMessageV2?.message) {
      node = node.viewOnceMessageV2.message;
    } else if (node.viewOnceMessageV2Extension?.message) {
      node = node.viewOnceMessageV2Extension.message;
    } else if (node.documentWithCaptionMessage?.message) {
      node = node.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return node;
}

function findAttachmentInMessage(message) {
  if (!message?.message) return null;

  const direct = unwrapMessageNode(message.message);
  if (direct?.imageMessage) {
    return { kind: 'image', media: direct.imageMessage, source: 'attached' };
  }
  if (direct?.documentMessage) {
    return { kind: 'document', media: direct.documentMessage, source: 'attached' };
  }

  const quotedRaw = direct?.extendedTextMessage?.contextInfo?.quotedMessage
    || message.message?.extendedTextMessage?.contextInfo?.quotedMessage
    || direct?.imageMessage?.contextInfo?.quotedMessage
    || direct?.documentMessage?.contextInfo?.quotedMessage;

  if (quotedRaw) {
    const quoted = unwrapMessageNode(quotedRaw);
    if (quoted?.imageMessage) {
      return { kind: 'image', media: quoted.imageMessage, source: 'quoted' };
    }
    if (quoted?.documentMessage) {
      return { kind: 'document', media: quoted.documentMessage, source: 'quoted' };
    }
  }

  return null;
}

async function downloadMediaBufferLimited(mediaObj, mediaType, maxBytes = MAX_DOWNLOAD_BYTES) {
  if (!mediaObj) return null;
  const declaredLen = Number(mediaObj.fileLength?.low ?? mediaObj.fileLength ?? 0);
  if (declaredLen > maxBytes) {
    throw new Error(`File too large (${(declaredLen / (1024 * 1024)).toFixed(1)} MB). Max allowed is ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }

  const stream = await downloadContentFromMessage(mediaObj, mediaType);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`File exceeded ${Math.round(maxBytes / (1024 * 1024))} MB download limit.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function isMostlyPrintableText(buffer) {
  if (!buffer || buffer.length === 0) return false;
  const sampleLen = Math.min(buffer.length, 4096);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buffer[i];
    if (b === 0) return false; // binary NUL byte
    if (b < 9 || (b > 13 && b < 32)) suspicious++;
  }
  return (suspicious / sampleLen) < 0.05;
}

function truncateText(text, maxChars = MAX_EXTRACTED_CHARS) {
  const clean = String(text || '').replace(/\0/g, '').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n\n[... content truncated at ${maxChars} characters ...]`;
}

function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === 'b') out += '\b';
    else if (esc === 'f') out += '\f';
    else if (esc === '(' || esc === ')' || esc === '\\') out += esc;
    else if (esc === '\r' || esc === '\n') {
      if (esc === '\r' && raw[i + 1] === '\n') i++;
    } else if (/[0-7]/.test(esc)) {
      let oct = esc;
      if (/[0-7]/.test(raw[i + 1] || '')) oct += raw[++i];
      if (/[0-7]/.test(raw[i + 1] || '')) oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += esc;
    }
  }
  return out;
}

function extractTextFromPdfContentStream(contentStr) {
  const pieces = [];
  // Match text showing operators: (text) Tj or [(text)...] TJ
  const btBlocks = contentStr.match(/BT[\s\S]*?ET/g) || [contentStr];
  for (const block of btBlocks) {
    let i = 0;
    let inParens = false;
    let depth = 0;
    let current = '';
    while (i < block.length) {
      const ch = block[i];
      if (!inParens) {
        if (ch === '(') {
          inParens = true;
          depth = 1;
          current = '';
        }
      } else {
        if (ch === '\\') {
          current += ch + (block[i + 1] || '');
          i += 2;
          continue;
        }
        if (ch === '(') {
          depth++;
          current += ch;
        } else if (ch === ')') {
          depth--;
          if (depth === 0) {
            inParens = false;
            const decoded = decodePdfLiteralString(current).trim();
            if (decoded) pieces.push(decoded);
          } else {
            current += ch;
          }
        } else {
          current += ch;
        }
      }
      i++;
    }
  }
  return pieces.join(' ').replace(/\s{2,}/g, ' ').trim();
}

function extractPdfTextPureJs(buffer) {
  const latin = buffer.toString('latin1');
  const extractedChunks = [];
  let cursor = 0;

  while (cursor < latin.length) {
    const streamIdx = latin.indexOf('stream', cursor);
    if (streamIdx === -1) break;

    let dataStart = streamIdx + 6;
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
    else if (latin[dataStart] === '\n' || latin[dataStart] === '\r') dataStart += 1;
    else {
      cursor = streamIdx + 6;
      continue;
    }

    const endStreamIdx = latin.indexOf('endstream', dataStart);
    if (endStreamIdx === -1) break;

    const dictWindow = latin.slice(Math.max(0, streamIdx - 300), streamIdx);
    const rawSlice = buffer.subarray(dataStart, endStreamIdx);
    cursor = endStreamIdx + 9;

    let decodedBuf = rawSlice;
    if (/\/FlateDecode/i.test(dictWindow)) {
      try {
        decodedBuf = zlib.inflateSync(rawSlice);
      } catch (_) {
        try {
          decodedBuf = zlib.inflateRawSync(rawSlice);
        } catch (_) {
          continue;
        }
      }
    }

    const contentStr = decodedBuf.toString('latin1');
    if (contentStr.includes('Tj') || contentStr.includes('TJ') || contentStr.includes('BT')) {
      const txt = extractTextFromPdfContentStream(contentStr);
      if (txt) extractedChunks.push(txt);
    }
  }

  // Fallback scan on uncompressed PDF content if no streams yielded text
  if (extractedChunks.length === 0) {
    const directTxt = extractTextFromPdfContentStream(latin);
    if (directTxt) extractedChunks.push(directTxt);
  }

  return extractedChunks.join('\n').trim();
}

async function extractOfficeOrZipText(buffer, ext) {
  const zip = await JSZip.loadAsync(buffer);
  const fileNames = Object.keys(zip.files).filter(name => !zip.files[name].dir);

  if (ext === '.docx' && zip.files['word/document.xml']) {
    const xml = await zip.files['word/document.xml'].async('string');
    const text = decodeXmlEntities(
      xml
        .replace(/<\/w:p>/g, '\n')
        .replace(/<w:tab\/>/g, '\t')
        .replace(/<[^>]+>/g, '')
    );
    return text.replace(/\n{3,}/g, '\n\n').trim();
  }

  if (ext === '.pptx') {
    const slides = fileNames
      .filter(n => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (slides.length > 0) {
      const out = [];
      for (const s of slides) {
        const xml = await zip.files[s].async('string');
        const txt = decodeXmlEntities(xml.replace(/<\/a:p>/g, '\n').replace(/<[^>]+>/g, '')).trim();
        if (txt) out.push(`--- ${path.basename(s)} ---\n${txt}`);
      }
      return out.join('\n\n');
    }
  }

  if (ext === '.xlsx') {
    const parts = [];
    if (zip.files['xl/sharedStrings.xml']) {
      const xml = await zip.files['xl/sharedStrings.xml'].async('string');
      const strings = [];
      const matches = xml.match(/<si>[\s\S]*?<\/si>/g) || [];
      for (const m of matches) {
        const val = decodeXmlEntities(m.replace(/<[^>]+>/g, '')).trim();
        if (val) strings.push(val);
      }
      if (strings.length > 0) parts.push(`Shared Strings / Cells:\n${strings.join(' | ')}`);
    }
    const sheets = fileNames
      .filter(n => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .slice(0, 5);
    for (const sh of sheets) {
      const xml = await zip.files[sh].async('string');
      const nums = decodeXmlEntities(xml.replace(/<\/row>/g, '\n').replace(/<v>([^<]+)<\/v>/g, ' $1 ').replace(/<[^>]+>/g, '')).trim();
      if (nums) parts.push(`--- ${path.basename(sh)} ---\n${nums}`);
    }
    if (parts.length > 0) return parts.join('\n\n');
  }

  // Generic ZIP: list structure + read text files inside
  const summary = [`ZIP Archive Contents (${fileNames.length} files):`, ...fileNames.slice(0, 50)];
  let totalRead = 0;
  for (const name of fileNames.slice(0, 12)) {
    if (totalRead >= 12000) break;
    const fExt = path.extname(name).toLowerCase();
    if (TEXT_EXTENSIONS.has(fExt) || !fExt) {
      const buf = await zip.files[name].async('nodebuffer');
      if (buf.length > 0 && buf.length < 150000 && isMostlyPrintableText(buf)) {
        const snippet = buf.toString('utf8').slice(0, 3000);
        totalRead += snippet.length;
        summary.push(`\n--- File: ${name} ---\n${snippet}`);
      }
    }
  }
  return summary.join('\n');
}

async function extractDocumentContent(buffer, fileName, mimetype) {
  const ext = path.extname(fileName || '').toLowerCase();
  const mime = String(mimetype || '').toLowerCase();

  if (ext === '.pdf' || mime === 'application/pdf') {
    const text = extractPdfTextPureJs(buffer);
    if (!text) {
      return {
        ok: true,
        summaryOnly: true,
        text: '[PDF document uploaded, but no extractable text layer was found — it may be a scanned/image-only PDF or encrypted PDF.]'
      };
    }
    return { ok: true, text: truncateText(text) };
  }

  if (['.docx', '.pptx', '.xlsx', '.zip'].includes(ext) || mime.includes('wordprocessingml') || mime.includes('spreadsheetml') || mime.includes('presentationml') || mime === 'application/zip') {
    try {
      const text = await extractOfficeOrZipText(buffer, ext || (mime.includes('wordprocessingml') ? '.docx' : mime.includes('spreadsheetml') ? '.xlsx' : mime.includes('presentationml') ? '.pptx' : '.zip'));
      return { ok: true, text: truncateText(text || '[Archive/Document had no readable text]') };
    } catch (err) {
      return { ok: false, error: `Could not parse archive/office document: ${err.message}` };
    }
  }

  const isTextMime = mime.startsWith('text/')
    || mime.includes('json')
    || mime.includes('javascript')
    || mime.includes('xml')
    || mime.includes('yaml')
    || mime.includes('csv')
    || mime.includes('x-sh');

  if (TEXT_EXTENSIONS.has(ext) || isTextMime || isMostlyPrintableText(buffer)) {
    return { ok: true, text: truncateText(buffer.toString('utf8')) };
  }

  return {
    ok: true,
    summaryOnly: true,
    text: `[Binary file attached: ${fileName || 'unknown'}, type: ${mimetype || 'unknown'}, size: ${(buffer.length / 1024).toFixed(1)} KB. Raw binary contents cannot be read as plain text.]`
  };
}

/**
 * Inspects message (or its quoted message) for an attached image or document
 * and returns a structured payload ready for AI prompt injection.
 */
async function extractAiAttachment(message) {
  const found = findAttachmentInMessage(message);
  if (!found) return null;

  if (found.kind === 'image') {
    const mimetype = found.media.mimetype || 'image/jpeg';
    const buffer = await downloadMediaBufferLimited(found.media, 'image', MAX_IMAGE_BYTES);
    const caption = (found.media.caption || '').trim();
    return {
      kind: 'image',
      source: found.source,
      mimetype,
      caption,
      dataUrl: `data:${mimetype};base64,${buffer.toString('base64')}`,
      sizeBytes: buffer.length
    };
  }

  if (found.kind === 'document') {
    const fileName = found.media.fileName || 'document';
    const mimetype = found.media.mimetype || 'application/octet-stream';
    const caption = (found.media.caption || '').trim();
    const buffer = await downloadMediaBufferLimited(found.media, 'document', MAX_DOWNLOAD_BYTES);

    // Handle image sent as uncompressed document
    if (mimetype.startsWith('image/') && buffer.length <= MAX_IMAGE_BYTES) {
      return {
        kind: 'image',
        source: found.source,
        fileName,
        mimetype,
        caption,
        dataUrl: `data:${mimetype};base64,${buffer.toString('base64')}`,
        sizeBytes: buffer.length
      };
    }

    const parsed = await extractDocumentContent(buffer, fileName, mimetype);
    return {
      kind: 'document',
      source: found.source,
      fileName,
      mimetype,
      caption,
      sizeBytes: buffer.length,
      text: parsed.ok ? parsed.text : `[Error reading file ${fileName}: ${parsed.error}]`
    };
  }

  return null;
}

module.exports = {
  findAttachmentInMessage,
  extractAiAttachment,
  extractDocumentContent,
  extractPdfTextPureJs,
  unwrapMessageNode
};
